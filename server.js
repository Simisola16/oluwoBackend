require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const compression = require('compression');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const { connectDB, getDB, buildIdFilter, serializeDoc } = require('./db');
const { signAdminToken, requireAdmin } = require('./middleware/auth');
const {
  getJsonCache,
  setJsonCache,
  invalidatePrefix,
  getMediaCache,
  setMediaCache,
  invalidateMedia,
} = require('./cache');

const app = express();
const PORT = Number(process.env.PORT) || 5000;

// Middleware
app.use(compression({ threshold: 1024 }));
const corsOptions = {
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Helpers
function parseLimit(queryLimit) {
  if (!queryLimit) return 0;
  const n = parseInt(queryLimit, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 500) : 0;
}

function parseSkip(querySkip) {
  if (!querySkip) return 0;
  const n = parseInt(querySkip, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function parseSafeDate(value) {
  if (!value) return new Date();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

function docVersion(doc) {
  const ts = doc.updatedAt || doc.uploadedAt || doc.createdAt;
  if (!ts) return '1';
  const ms = new Date(ts).getTime();
  return Number.isFinite(ms) ? String(ms) : '1';
}

function decodeDataUri(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const match = raw.match(/^data:([^;]+);base64,(.+)$/s);
  if (!match) return null;
  return {
    contentType: match[1].trim(),
    buffer: Buffer.from(match[2], 'base64'),
  };
}

// ============================================================================
// Binary Image Streaming Endpoint (33% smaller than base64 + Immutable Cache)
// ============================================================================
const MEDIA_FIELDS = {
  settings: ['url'],
  hero_slides: ['url'],
  news: ['media', 'image'],
  activities: ['media', 'image'],
  gallery: ['src', 'media'],
};

app.get('/api/media/:collection/:id', async (req, res) => {
  try {
    const colName = String(req.params.collection || '').toLowerCase();
    const id = req.params.id;
    const fields = MEDIA_FIELDS[colName];
    if (!fields) {
      return res.status(404).send('Not found');
    }

    const cacheKey = `${colName}:${id}`;
    let cached = getMediaCache(cacheKey);

    if (!cached) {
      const db = getDB();
      const projection = {};
      fields.forEach((f) => { projection[f] = 1; });

      const filter = colName === 'settings' ? { _id: id } : buildIdFilter(id);
      const doc = await db.collection(colName).findOne(filter, { projection });
      if (!doc) return res.status(404).send('Image not found');

      const raw = fields.map((f) => doc[f]).find((v) => typeof v === 'string' && v.length > 0);
      if (!raw) return res.status(404).send('Image not found');

      if (/^https?:\/\//i.test(raw)) {
        return res.redirect(302, raw);
      }

      const decoded = decodeDataUri(raw);
      if (!decoded) return res.status(415).send('Unsupported media format');

      const etag = `"${crypto.createHash('sha1').update(decoded.buffer).digest('hex')}"`;
      cached = { ...decoded, etag };
      setMediaCache(cacheKey, cached);
    }

    res.setHeader('ETag', cached.etag);
    res.setHeader(
      'Cache-Control',
      colName === 'settings'
        ? 'public, max-age=3600, stale-while-revalidate=86400'
        : 'public, max-age=31536000, immutable'
    );

    if (req.headers['if-none-match'] === cached.etag) {
      return res.status(304).end();
    }

    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('Content-Length', cached.buffer.length);
    return res.send(cached.buffer);
  } catch (err) {
    console.error('Stream media error:', err);
    return res.status(500).send('Failed to load media');
  }
});

// ============================================================================
// Health Check
// ============================================================================
app.get('/api/health', async (req, res) => {
  try {
    const db = getDB();
    await db.command({ ping: 1 });
    res.json({
      ok: true,
      database: db.databaseName,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

// ============================================================================
// Auth Routes (replaces Firebase Auth)
// ============================================================================
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const db = getDB();
    const admin = await db
      .collection('admins')
      .findOne({ email: String(email).trim().toLowerCase() });

    if (!admin) {
      return res.status(401).json({ error: 'No account found with this email address.' });
    }

    const valid = await bcrypt.compare(String(password), admin.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Incorrect password.' });
    }

    const token = signAdminToken(admin);
    return res.json({
      token,
      user: {
        id: String(admin._id),
        email: admin.email,
        name: admin.name || 'Palace Administrator',
      },
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Server error during login.' });
  }
});

app.get('/api/auth/me', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const admin = await db
      .collection('admins')
      .findOne({ email: req.admin.email }, { projection: { passwordHash: 0 } });

    if (!admin) {
      return res.status(401).json({ error: 'Admin account not found.' });
    }

    return res.json({
      user: {
        id: String(admin._id),
        email: admin.email,
        name: admin.name || 'Palace Administrator',
      },
    });
  } catch (err) {
    console.error('Auth me error:', err);
    return res.status(500).json({ error: 'Failed to verify session.' });
  }
});

app.post('/api/auth/logout', (req, res) => {
  return res.json({ ok: true });
});

app.post('/api/auth/change-password', requireAdmin, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword || String(newPassword).length < 6) {
      return res.status(400).json({
        error: 'Current password and a new password (min 6 characters) are required.',
      });
    }

    const db = getDB();
    const admin = await db.collection('admins').findOne({ email: req.admin.email });
    if (!admin) {
      return res.status(404).json({ error: 'Admin account not found.' });
    }

    const valid = await bcrypt.compare(String(currentPassword), admin.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }

    const passwordHash = await bcrypt.hash(String(newPassword), 12);
    await db
      .collection('admins')
      .updateOne({ _id: admin._id }, { $set: { passwordHash, updatedAt: new Date() } });

    return res.json({ ok: true, message: 'Password updated successfully.' });
  } catch (err) {
    console.error('Change password error:', err);
    return res.status(500).json({ error: 'Failed to change password.' });
  }
});

// ============================================================================
// Hero Slideshow Routes (Up to 5 Admin-Managed Hero Images)
// ============================================================================
const MAX_HERO_SLIDES = 5;

function serializeHeroSlide(doc, isLite) {
  const s = serializeDoc(doc);
  if (doc.externalUrl) {
    s.url = doc.externalUrl;
  } else if (isLite) {
    s.url = `/api/media/hero_slides/${s.id}?v=${docVersion(doc)}`;
  }
  s.tag = s.tag || 'Royal Portrait';
  s.title = s.title || 'His Imperial Majesty, Oba Abdulrasheed Adewale Akanbi';
  s.order = Number.isFinite(Number(s.order)) ? Number(s.order) : 0;
  return s;
}

app.get('/api/hero-slides', async (req, res) => {
  try {
    const isLite = req.query.lite === '1' || req.query.lite === 'true';
    const cacheKey = `hero:slides:${isLite ? 'lite' : 'full'}`;
    if (isLite) {
      const hit = getJsonCache(cacheKey);
      if (hit) {
        res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
        return res.json(hit);
      }
    }

    const db = getDB();
    const findOpts = isLite ? { projection: { url: 0 } } : {};
    const docs = await db
      .collection('hero_slides')
      .find({}, findOpts)
      .sort({ order: 1, createdAt: 1, _id: 1 })
      .allowDiskUse(true)
      .limit(MAX_HERO_SLIDES)
      .toArray();

    const items = docs.map((doc) => serializeHeroSlide(doc, isLite));
    const payload = { items, total: items.length, maxSlides: MAX_HERO_SLIDES };
    if (isLite) {
      setJsonCache(cacheKey, payload);
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    }
    return res.json(payload);
  } catch (err) {
    console.error('Get hero slides error:', err);
    return res.status(500).json({ error: 'Failed to load hero slideshow images.' });
  }
});

app.post('/api/hero-slides', requireAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const incoming = Array.isArray(body.items) ? body.items : [body];
    const valid = incoming.filter((item) => item && (item.url || item.externalUrl));

    if (valid.length === 0) {
      return res.status(400).json({ error: 'At least one hero image is required.' });
    }

    const db = getDB();
    const col = db.collection('hero_slides');
    const existing = await col
      .find({}, { projection: { _id: 1, order: 1 } })
      .sort({ order: 1, createdAt: 1, _id: 1 })
      .toArray();

    if (existing.length + valid.length > MAX_HERO_SLIDES) {
      const remaining = Math.max(0, MAX_HERO_SLIDES - existing.length);
      return res.status(400).json({
        error:
          remaining === 0
            ? `Maximum of ${MAX_HERO_SLIDES} hero images reached. Delete an image first to upload a new one.`
            : `You can only upload ${remaining} more hero image${remaining === 1 ? '' : 's'} (${existing.length}/${MAX_HERO_SLIDES} currently used).`,
      });
    }

    const maxOrder = existing.reduce((max, d) => Math.max(max, Number(d.order) || 0), -1);
    const now = new Date();
    const docsToInsert = valid.map((item, idx) => {
      const rawUrl = String(item.url || item.externalUrl || '').trim();
      const isInlineData = rawUrl.startsWith('data:');
      return {
        ...(isInlineData ? { url: rawUrl } : { externalUrl: rawUrl }),
        tag: String(item.tag || 'Royal Showcase').trim() || 'Royal Showcase',
        title:
          String(item.title || 'His Imperial Majesty, Oba Abdulrasheed Adewale Akanbi').trim() ||
          'His Imperial Majesty, Oba Abdulrasheed Adewale Akanbi',
        fileName: String(item.fileName || `hero-slide-${existing.length + idx + 1}`).trim(),
        fileSize: Number(item.fileSize) || 0,
        order: maxOrder + 1 + idx,
        createdAt: new Date(now.getTime() + idx * 10),
        updatedAt: now,
      };
    });

    const insertResult = await col.insertMany(docsToInsert);
    invalidatePrefix('hero:');

    const insertedItems = docsToInsert.map((doc, idx) =>
      serializeHeroSlide({ _id: insertResult.insertedIds[idx], ...doc }, true)
    );

    return res.status(201).json({
      ok: true,
      items: insertedItems,
      total: existing.length + insertedItems.length,
      maxSlides: MAX_HERO_SLIDES,
    });
  } catch (err) {
    console.error('Create hero slides error:', err);
    return res.status(500).json({ error: 'Failed to upload hero image(s).' });
  }
});

app.put('/api/hero-slides/reorder', requireAdmin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (ids.length === 0) {
      return res.status(400).json({ error: 'Ordered slide IDs are required.' });
    }

    const db = getDB();
    const col = db.collection('hero_slides');
    const now = new Date();
    const ops = ids.map((id, index) => ({
      updateOne: {
        filter: buildIdFilter(id),
        update: { $set: { order: index, updatedAt: now } },
      },
    }));

    await col.bulkWrite(ops);
    invalidatePrefix('hero:');
    return res.json({ ok: true });
  } catch (err) {
    console.error('Reorder hero slides error:', err);
    return res.status(500).json({ error: 'Failed to reorder hero slides.' });
  }
});

app.put('/api/hero-slides/:id', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const col = db.collection('hero_slides');
    const filter = buildIdFilter(req.params.id);
    const existing = await col.findOne(filter, { projection: { _id: 1 } });
    if (!existing) {
      return res.status(404).json({ error: 'Hero slide not found.' });
    }

    const { title, tag, url, fileName, fileSize, order } = req.body || {};
    const updateSet = { updatedAt: new Date() };
    const updateUnset = {};

    if (title !== undefined) {
      updateSet.title =
        String(title).trim() || 'His Imperial Majesty, Oba Abdulrasheed Adewale Akanbi';
    }
    if (tag !== undefined) {
      updateSet.tag = String(tag).trim() || 'Royal Portrait';
    }
    if (order !== undefined && Number.isFinite(Number(order))) {
      updateSet.order = Number(order);
    }
    if (url !== undefined && String(url).trim()) {
      const rawUrl = String(url).trim();
      if (rawUrl.startsWith('data:')) {
        updateSet.url = rawUrl;
        updateUnset.externalUrl = '';
      } else {
        updateSet.externalUrl = rawUrl;
        updateUnset.url = '';
      }
      if (fileName !== undefined) updateSet.fileName = String(fileName);
      if (fileSize !== undefined) updateSet.fileSize = Number(fileSize) || 0;
    }

    const updateDoc = { $set: updateSet };
    if (Object.keys(updateUnset).length > 0) updateDoc.$unset = updateUnset;

    await col.updateOne({ _id: existing._id }, updateDoc);
    invalidatePrefix('hero:');
    if (url !== undefined) invalidateMedia(`hero_slides:${String(existing._id)}`);

    const updated = await col.findOne({ _id: existing._id }, { projection: { url: 0 } });
    return res.json({ ok: true, data: serializeHeroSlide(updated, true) });
  } catch (err) {
    console.error('Update hero slide error:', err);
    return res.status(500).json({ error: 'Failed to update hero slide.' });
  }
});

app.delete('/api/hero-slides/:id', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const col = db.collection('hero_slides');
    const filter = buildIdFilter(req.params.id);
    const existing = await col.findOne(filter, { projection: { _id: 1 } });
    if (!existing) {
      return res.status(404).json({ error: 'Hero slide not found.' });
    }

    await col.deleteOne({ _id: existing._id });

    // Re-normalize remaining slide order to 0..n-1
    const remaining = await col
      .find({}, { projection: { _id: 1 } })
      .sort({ order: 1, createdAt: 1, _id: 1 })
      .toArray();
    if (remaining.length > 0) {
      await col.bulkWrite(
        remaining.map((doc, idx) => ({
          updateOne: { filter: { _id: doc._id }, update: { $set: { order: idx } } },
        }))
      );
    }

    invalidatePrefix('hero:');
    invalidateMedia(`hero_slides:${String(existing._id)}`);
    return res.json({ ok: true, total: remaining.length, maxSlides: MAX_HERO_SLIDES });
  } catch (err) {
    console.error('Delete hero slide error:', err);
    return res.status(500).json({ error: 'Failed to delete hero slide.' });
  }
});

// ============================================================================
// Settings / Legacy Single Hero Image Routes (Backward Compatibility)
// ============================================================================
app.get('/api/settings/hero', async (req, res) => {
  try {
    const isLite = req.query.lite === '1' || req.query.lite === 'true';
    const cacheKey = `hero:${isLite ? 'lite' : 'full'}`;
    const hit = getJsonCache(cacheKey);
    if (hit) {
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      return res.json(hit);
    }

    const db = getDB();
    const options = isLite ? { projection: { url: 0 } } : {};
    const doc = await db.collection('settings').findOne({ _id: 'hero' }, options);
    if (!doc) {
      const emptyPayload = { exists: false, data: null };
      setJsonCache(cacheKey, emptyPayload, 60000);
      return res.json(emptyPayload);
    }

    const serialized = serializeDoc(doc);
    if (isLite) {
      serialized.url = `/api/media/settings/hero?v=${docVersion(doc)}`;
    }
    const payload = { exists: true, data: serialized };
    if (isLite) setJsonCache(cacheKey, payload);
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    return res.json(payload);
  } catch (err) {
    console.error('Get hero error:', err);
    return res.status(500).json({ error: 'Failed to load hero image.' });
  }
});

app.put('/api/settings/hero', requireAdmin, async (req, res) => {
  try {
    const { url, fileName, fileSize } = req.body || {};
    if (!url) {
      return res.status(400).json({ error: 'Image URL / data is required.' });
    }

    const db = getDB();
    const now = new Date();
    const docData = {
      url,
      fileName: fileName || 'hero-image',
      fileSize: Number(fileSize) || 0,
      uploadedAt: now,
      updatedAt: now,
    };

    await db
      .collection('settings')
      .updateOne({ _id: 'hero' }, { $set: docData }, { upsert: true });

    invalidatePrefix('hero:');
    invalidateMedia('settings:hero');

    const saved = await db.collection('settings').findOne({ _id: 'hero' }, { projection: { url: 0 } });
    const serialized = serializeDoc(saved);
    serialized.url = `/api/media/settings/hero?v=${docVersion(saved)}`;
    return res.json({ ok: true, data: serialized });
  } catch (err) {
    console.error('Update hero error:', err);
    return res.status(500).json({ error: 'Failed to update hero image.' });
  }
});

app.delete('/api/settings/hero', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    await db.collection('settings').deleteOne({ _id: 'hero' });
    invalidatePrefix('hero:');
    invalidateMedia('settings:hero');
    return res.json({ ok: true });
  } catch (err) {
    console.error('Delete hero error:', err);
    return res.status(500).json({ error: 'Failed to delete hero image.' });
  }
});

// ============================================================================
// News Routes
// ============================================================================
app.get('/api/news', async (req, res) => {
  try {
    const isLite = req.query.lite === '1' || req.query.lite === 'true';
    const limit = parseLimit(req.query.limit);
    const skip = parseSkip(req.query.skip);
    const cacheKey = `news:${isLite ? 'lite' : 'full'}:${limit}:${skip}`;

    if (isLite) {
      const hit = getJsonCache(cacheKey);
      if (hit) {
        res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
        return res.json(hit);
      }
    }

    const db = getDB();
    const col = db.collection('news');
    const findOpts = isLite ? { projection: { media: 0, image: 0 } } : {};

    let cursor = col.find({}, findOpts).sort({ createdAt: -1, _id: -1 }).allowDiskUse(true);
    if (skip > 0) cursor = cursor.skip(skip);
    if (limit > 0) cursor = cursor.limit(limit);

    const [docs, total] = await Promise.all([cursor.toArray(), col.countDocuments()]);
    const items = docs.map((doc) => {
      const s = serializeDoc(doc);
      if (isLite) {
        s.media = `/api/media/news/${s.id}?v=${docVersion(doc)}`;
      }
      return s;
    });

    const payload = { items, total };
    if (isLite) {
      setJsonCache(cacheKey, payload);
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    }
    return res.json(payload);
  } catch (err) {
    console.error('Get news error:', err);
    return res.status(500).json({ error: 'Failed to load news.' });
  }
});

app.get('/api/news/:id', async (req, res) => {
  try {
    const db = getDB();
    const doc = await db.collection('news').findOne(buildIdFilter(req.params.id));
    if (!doc) return res.status(404).json({ error: 'News item not found.' });
    return res.json({ data: serializeDoc(doc) });
  } catch (err) {
    console.error('Get single news error:', err);
    return res.status(500).json({ error: 'Failed to load news item.' });
  }
});

app.post('/api/news', requireAdmin, async (req, res) => {
  try {
    const { title, date, excerpt, content, media, mediaType, badge } = req.body || {};
    if (!title || !excerpt || !media) {
      return res.status(400).json({ error: 'Title, excerpt, and media are required.' });
    }

    const db = getDB();
    const now = new Date();
    const newDoc = {
      title: String(title).trim(),
      date: parseSafeDate(date),
      excerpt: String(excerpt).trim(),
      ...(content ? { content: String(content).trim() } : {}),
      ...(badge ? { badge: String(badge).trim() } : {}),
      media,
      mediaType: mediaType || 'image',
      views: 0,
      createdAt: now,
      updatedAt: now,
    };

    const result = await db.collection('news').insertOne(newDoc);
    invalidatePrefix('news:');
    return res.status(201).json({
      ok: true,
      data: serializeDoc({ _id: result.insertedId, ...newDoc }),
    });
  } catch (err) {
    console.error('Create news error:', err);
    return res.status(500).json({ error: 'Failed to add news item.' });
  }
});

app.put('/api/news/:id', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const filter = buildIdFilter(req.params.id);
    const existing = await db.collection('news').findOne(filter, { projection: { _id: 1 } });
    if (!existing) {
      return res.status(404).json({ error: 'News item not found.' });
    }

    const { title, date, excerpt, content, media, mediaType, badge } = req.body || {};
    const updateFields = {
      updatedAt: new Date(),
    };

    if (title !== undefined) updateFields.title = String(title).trim();
    if (date !== undefined) updateFields.date = parseSafeDate(date);
    if (excerpt !== undefined) updateFields.excerpt = String(excerpt).trim();
    if (content !== undefined) updateFields.content = String(content).trim();
    if (badge !== undefined) updateFields.badge = String(badge).trim();
    if (mediaType !== undefined) updateFields.mediaType = mediaType;
    if (media !== undefined) updateFields.media = media;

    await db.collection('news').updateOne({ _id: existing._id }, { $set: updateFields });
    invalidatePrefix('news:');
    if (media !== undefined) invalidateMedia(`news:${String(existing._id)}`);

    const updated = await db.collection('news').findOne({ _id: existing._id }, { projection: { media: 0, image: 0 } });
    const serialized = serializeDoc(updated);
    serialized.media = `/api/media/news/${serialized.id}?v=${docVersion(updated)}`;
    return res.json({ ok: true, data: serialized });
  } catch (err) {
    console.error('Update news error:', err);
    return res.status(500).json({ error: 'Failed to update news item.' });
  }
});

app.post('/api/news/:id/view', async (req, res) => {
  try {
    const db = getDB();
    const filter = buildIdFilter(req.params.id);
    const result = await db.collection('news').findOneAndUpdate(
      filter,
      { $inc: { views: 1 } },
      { returnDocument: 'after', projection: { views: 1 } }
    );
    if (!result) {
      return res.status(404).json({ error: 'News item not found.' });
    }
    invalidatePrefix('news:');
    return res.json({ ok: true, views: Number(result.views) || 1 });
  } catch (err) {
    console.error('Increment news view error:', err);
    return res.status(500).json({ error: 'Failed to record news view.' });
  }
});

app.delete('/api/news/:id', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const result = await db.collection('news').deleteOne(buildIdFilter(req.params.id));
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'News item not found.' });
    }
    invalidatePrefix('news:');
    invalidateMedia(`news:${req.params.id}`);
    return res.json({ ok: true });
  } catch (err) {
    console.error('Delete news error:', err);
    return res.status(500).json({ error: 'Failed to delete news item.' });
  }
});

// ============================================================================
// Activities Routes
// ============================================================================
app.get('/api/activities', async (req, res) => {
  try {
    const isLite = req.query.lite === '1' || req.query.lite === 'true';
    const limit = parseLimit(req.query.limit);
    const skip = parseSkip(req.query.skip);
    const statusFilter = req.query.status && ['upcoming', 'past'].includes(req.query.status) ? req.query.status : '';
    const cacheKey = `activities:${isLite ? 'lite' : 'full'}:${statusFilter}:${limit}:${skip}`;

    if (isLite) {
      const hit = getJsonCache(cacheKey);
      if (hit) {
        res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
        return res.json(hit);
      }
    }

    const db = getDB();
    const col = db.collection('activities');
    const query = statusFilter ? { status: statusFilter } : {};
    const findOpts = isLite ? { projection: { media: 0, image: 0 } } : {};

    let cursor = col.find(query, findOpts).sort({ createdAt: -1, _id: -1 }).allowDiskUse(true);
    if (skip > 0) cursor = cursor.skip(skip);
    if (limit > 0) cursor = cursor.limit(limit);

    const [docs, total] = await Promise.all([cursor.toArray(), col.countDocuments(query)]);
    const items = docs.map((doc) => {
      const s = serializeDoc(doc);
      if (isLite) {
        s.media = `/api/media/activities/${s.id}?v=${docVersion(doc)}`;
      }
      return s;
    });

    const payload = { items, total };
    if (isLite) {
      setJsonCache(cacheKey, payload);
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    }
    return res.json(payload);
  } catch (err) {
    console.error('Get activities error:', err);
    return res.status(500).json({ error: 'Failed to load activities.' });
  }
});

app.post('/api/activities', requireAdmin, async (req, res) => {
  try {
    const { title, status, date, desc, media, mediaType } = req.body || {};
    if (!title || !date || !desc || !media) {
      return res.status(400).json({ error: 'Title, date, description, and media are required.' });
    }

    const db = getDB();
    const now = new Date();
    const newDoc = {
      title: String(title).trim(),
      status: status || 'upcoming',
      date: String(date).trim(),
      desc: String(desc).trim(),
      media,
      mediaType: mediaType || 'image',
      views: 0,
      createdAt: now,
      updatedAt: now,
    };

    const result = await db.collection('activities').insertOne(newDoc);
    invalidatePrefix('activities:');
    return res.status(201).json({
      ok: true,
      data: serializeDoc({ _id: result.insertedId, ...newDoc }),
    });
  } catch (err) {
    console.error('Create activity error:', err);
    return res.status(500).json({ error: 'Failed to add activity.' });
  }
});

app.put('/api/activities/:id', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const filter = buildIdFilter(req.params.id);
    const existing = await db.collection('activities').findOne(filter, { projection: { _id: 1 } });
    if (!existing) {
      return res.status(404).json({ error: 'Activity not found.' });
    }

    const { title, status, date, desc, media, mediaType } = req.body || {};
    const updateFields = {
      updatedAt: new Date(),
    };

    if (title !== undefined) updateFields.title = String(title).trim();
    if (status !== undefined) updateFields.status = String(status).trim();
    if (date !== undefined) updateFields.date = String(date).trim();
    if (desc !== undefined) updateFields.desc = String(desc).trim();
    if (mediaType !== undefined) updateFields.mediaType = mediaType;
    if (media !== undefined) updateFields.media = media;

    await db.collection('activities').updateOne({ _id: existing._id }, { $set: updateFields });
    invalidatePrefix('activities:');
    if (media !== undefined) invalidateMedia(`activities:${String(existing._id)}`);

    const updated = await db.collection('activities').findOne({ _id: existing._id }, { projection: { media: 0, image: 0 } });
    const serialized = serializeDoc(updated);
    serialized.media = `/api/media/activities/${serialized.id}?v=${docVersion(updated)}`;
    return res.json({ ok: true, data: serialized });
  } catch (err) {
    console.error('Update activity error:', err);
    return res.status(500).json({ error: 'Failed to update activity.' });
  }
});

app.delete('/api/activities/:id', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const result = await db.collection('activities').deleteOne(buildIdFilter(req.params.id));
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'Activity not found.' });
    }
    invalidatePrefix('activities:');
    invalidateMedia(`activities:${req.params.id}`);
    return res.json({ ok: true });
  } catch (err) {
    console.error('Delete activity error:', err);
    return res.status(500).json({ error: 'Failed to delete activity.' });
  }
});

// ============================================================================
// Gallery Routes
// ============================================================================
app.get('/api/gallery', async (req, res) => {
  try {
    const isLite = req.query.lite === '1' || req.query.lite === 'true';
    const limit = parseLimit(req.query.limit);
    const skip = parseSkip(req.query.skip);
    const cacheKey = `gallery:${isLite ? 'lite' : 'full'}:${limit}:${skip}`;

    if (isLite) {
      const hit = getJsonCache(cacheKey);
      if (hit) {
        res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
        return res.json(hit);
      }
    }

    const db = getDB();
    const col = db.collection('gallery');
    const findOpts = isLite ? { projection: { src: 0, media: 0 } } : {};

    let cursor = col.find({}, findOpts).sort({ createdAt: -1, _id: -1 }).allowDiskUse(true);
    if (skip > 0) cursor = cursor.skip(skip);
    if (limit > 0) cursor = cursor.limit(limit);

    const [docs, total] = await Promise.all([cursor.toArray(), col.countDocuments()]);
    const items = docs.map((doc) => {
      const s = serializeDoc(doc);
      if (isLite) {
        s.src = `/api/media/gallery/${s.id}?v=${docVersion(doc)}`;
      }
      return s;
    });

    const payload = { items, total };
    if (isLite) {
      setJsonCache(cacheKey, payload);
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    }
    return res.json(payload);
  } catch (err) {
    console.error('Get gallery error:', err);
    return res.status(500).json({ error: 'Failed to load gallery.' });
  }
});

app.post('/api/gallery', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const body = req.body || {};
    const now = new Date();

    // Support both single object and batch { items: [...] }
    const rawItems = Array.isArray(body.items) ? body.items : [body];
    const docsToInsert = rawItems
      .filter((item) => item && item.src)
      .map((item) => ({
        src: item.src,
        title: item.title ? String(item.title).trim() : '',
        date: item.date ? String(item.date).trim() : now.toLocaleDateString(),
        fileSize: Number(item.fileSize) || 0,
        type: item.type || 'image',
        createdAt: now,
      }));

    if (docsToInsert.length === 0) {
      return res.status(400).json({ error: 'At least one gallery image (src) is required.' });
    }

    const result = await db.collection('gallery').insertMany(docsToInsert);
    invalidatePrefix('gallery:');
    const created = docsToInsert.map((doc, idx) =>
      serializeDoc({ _id: result.insertedIds[idx], ...doc })
    );

    return res.status(201).json({
      ok: true,
      count: created.length,
      items: created,
    });
  } catch (err) {
    console.error('Create gallery error:', err);
    return res.status(500).json({ error: 'Failed to upload gallery image(s).' });
  }
});

app.delete('/api/gallery/:id', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const result = await db.collection('gallery').deleteOne(buildIdFilter(req.params.id));
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'Gallery item not found.' });
    }
    invalidatePrefix('gallery:');
    invalidateMedia(`gallery:${req.params.id}`);
    return res.json({ ok: true });
  } catch (err) {
    console.error('Delete gallery error:', err);
    return res.status(500).json({ error: 'Failed to delete gallery item.' });
  }
});

// ============================================================================
// Contact Messages Routes
// ============================================================================
app.post('/api/messages', async (req, res) => {
  try {
    const { name, email, subject, message } = req.body || {};
    if (!name || !email || !subject || !message) {
      return res.status(400).json({ error: 'Please fill in all fields.' });
    }

    const db = getDB();
    const newDoc = {
      name: String(name).trim(),
      email: String(email).trim(),
      subject: String(subject).trim(),
      message: String(message).trim(),
      read: false,
      createdAt: new Date(),
    };

    const result = await db.collection('messages').insertOne(newDoc);
    return res.status(201).json({
      ok: true,
      data: serializeDoc({ _id: result.insertedId, ...newDoc }),
    });
  } catch (err) {
    console.error('Create message error:', err);
    return res.status(500).json({ error: 'Failed to send message.' });
  }
});

app.get('/api/messages', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const col = db.collection('messages');
    const docs = await col.find({}).sort({ createdAt: -1, _id: -1 }).allowDiskUse(true).toArray();
    return res.json({ items: docs.map(serializeDoc), total: docs.length });
  } catch (err) {
    console.error('Get messages error:', err);
    return res.status(500).json({ error: 'Failed to load messages.' });
  }
});

app.delete('/api/messages/:id', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const result = await db.collection('messages').deleteOne(buildIdFilter(req.params.id));
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'Message not found.' });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('Delete message error:', err);
    return res.status(500).json({ error: 'Failed to delete message.' });
  }
});

// ============================================================================
// Privacy-First Visitor Location Analytics (Stores Location Only — No IPs/PII)
// ============================================================================
const TIMEZONE_LOCATIONS = {
  'Africa/Lagos': { city: 'Lagos', region: 'Lagos State', country: 'Nigeria', code: 'NG' },
  'Europe/London': { city: 'London', region: 'England', country: 'United Kingdom', code: 'GB' },
  'America/New_York': { city: 'New York', region: 'New York', country: 'United States', code: 'US' },
  'America/Chicago': { city: 'Houston', region: 'Texas', country: 'United States', code: 'US' },
  'America/Los_Angeles': { city: 'Los Angeles', region: 'California', country: 'United States', code: 'US' },
  'America/Toronto': { city: 'Toronto', region: 'Ontario', country: 'Canada', code: 'CA' },
  'Asia/Dubai': { city: 'Dubai', region: 'Dubai', country: 'United Arab Emirates', code: 'AE' },
  'Europe/Berlin': { city: 'Berlin', region: 'Berlin', country: 'Germany', code: 'DE' },
  'Europe/Paris': { city: 'Paris', region: 'Ile-de-France', country: 'France', code: 'FR' },
  'Africa/Johannesburg': { city: 'Johannesburg', region: 'Gauteng', country: 'South Africa', code: 'ZA' },
  'Africa/Accra': { city: 'Accra', region: 'Greater Accra', country: 'Ghana', code: 'GH' },
  'Europe/Dublin': { city: 'Dublin', region: 'Leinster', country: 'Ireland', code: 'IE' },
  'Australia/Sydney': { city: 'Sydney', region: 'NSW', country: 'Australia', code: 'AU' },
  'America/Sao_Paulo': { city: 'Sao Paulo', region: 'SP', country: 'Brazil', code: 'BR' },
};

function extractClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'] || req.headers['true-client-ip'];
  const forwarded = req.headers['x-forwarded-for'];
  const raw = cfIp
    ? String(cfIp).trim()
    : Array.isArray(forwarded)
      ? forwarded[0]
      : typeof forwarded === 'string'
        ? forwarded.split(',')[0].trim()
        : req.socket?.remoteAddress || '';
  return raw.replace(/^::ffff:/, '').trim();
}

function isPrivateIp(ip) {
  if (!ip) return true;
  if (ip === '127.0.0.1' || ip === '::1' || ip === 'localhost') return true;
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[0-1])\.|169\.254\.)/.test(ip)) return true;
  if (/^(fc|fd|fe80)/i.test(ip)) return true;
  return false;
}

async function resolveVisitorLocation(req, timezoneHint) {
  // 1. Check platform geo headers (Vercel / Cloudflare / Render)
  const headerCountry = req.headers['x-vercel-ip-country'] || req.headers['cf-ipcountry'];
  const headerCity = req.headers['x-vercel-ip-city'] || req.headers['cf-ipcity'];
  const headerRegion = req.headers['x-vercel-ip-country-region'] || req.headers['cf-region'];

  let headerFallbackCountry = null;
  if (headerCountry && headerCountry !== 'XX') {
    const code = String(headerCountry).toUpperCase().slice(0, 2);
    const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
    let countryName = code;
    try {
      countryName = regionNames.of(code) || code;
    } catch {}

    // Only short-circuit immediately if we ALSO have the city header!
    // (Render/Cloudflare sends cf-ipcountry without city, so we fall through to IP lookup for city/state.)
    if (headerCity) {
      return {
        city: decodeURIComponent(String(headerCity)),
        region: headerRegion ? decodeURIComponent(String(headerRegion)) : '',
        country: countryName,
        code,
      };
    }
    headerFallbackCountry = { city: '', region: '', country: countryName, code };
  }

  // 2. Resolve public IP via lightweight geolocation lookups for exact City + State/Region (IP is NEVER saved)
  const ip = extractClientIp(req);
  if (!isPrivateIp(ip)) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const geo = await res.json();
        if (geo && geo.success && geo.country) {
          return {
            city: geo.city || geo.region || '',
            region: geo.region || '',
            country: geo.country,
            code: String(geo.country_code || 'GL').toUpperCase().slice(0, 2),
          };
        }
      }
    } catch {
      // Fall through to backup geo lookup
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(`https://get.geojs.io/v1/ip/geo/${encodeURIComponent(ip)}.json`, {
        signal: controller.signal,
      });
      clearTimeout(timeout);
      if (res.ok) {
        const geo = await res.json();
        if (geo && geo.country) {
          return {
            city: geo.city || geo.region || '',
            region: geo.region || '',
            country: geo.country,
            code: String(geo.country_code || 'GL').toUpperCase().slice(0, 2),
          };
        }
      }
    } catch {
      // Fallback gracefully
    }
  }

  // 3. If Cloudflare gave country but IP geo timed out, pair with timezone city if same country
  if (headerFallbackCountry) {
    if (timezoneHint && TIMEZONE_LOCATIONS[timezoneHint] && TIMEZONE_LOCATIONS[timezoneHint].code === headerFallbackCountry.code) {
      return TIMEZONE_LOCATIONS[timezoneHint];
    }
    return headerFallbackCountry;
  }

  // 4. Privacy-friendly timezone fallback (for localhost preview)
  if (timezoneHint && TIMEZONE_LOCATIONS[timezoneHint]) {
    return TIMEZONE_LOCATIONS[timezoneHint];
  }
  return { city: 'Iwo', region: 'Osun State', country: 'Nigeria', code: 'NG' };
}

// Public views-only endpoint for homepage (no location data exposed)
app.get('/api/analytics/views', async (req, res) => {
  try {
    const hit = getJsonCache('analytics:views');
    if (hit) {
      res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
      return res.json(hit);
    }
    const db = getDB();
    const summary = await db
      .collection('analytics_summary')
      .findOne({ _id: 'global' }, { projection: { totalViews: 1, periodLabel: 1 } });
    const totalViews = Number(summary?.totalViews) || 843420;
    const payload = {
      totalViews,
      periodLabel: summary?.periodLabel || 'Past 12 Months',
    };
    setJsonCache('analytics:views', payload, 60000);
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    return res.json(payload);
  } catch (err) {
    console.error('Get public views error:', err);
    return res.status(500).json({ error: 'Failed to load website views.' });
  }
});

app.get('/api/analytics/summary', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const limit = parseLimit(req.query.limit) || 100;

    const [summary, recentDocs] = await Promise.all([
      db.collection('analytics_summary').findOne({ _id: 'global' }),
      db
        .collection('visitor_locations')
        .find({}, { projection: { city: 1, region: 1, country: 1, code: 1, visitedAt: 1 } })
        .sort({ visitedAt: -1, _id: -1 })
        .allowDiskUse(true)
        .limit(limit)
        .toArray(),
    ]);

    const countries = Array.isArray(summary?.countries)
      ? [...summary.countries].sort((a, b) => (b.views || 0) - (a.views || 0))
      : [];

    const totalViews = Number(summary?.totalViews) || 843420;
    const nigeriaEntry = countries.find((c) => c.country === 'Nigeria');
    const nigeriaTotal = Number(nigeriaEntry?.views) || 624131;
    const nigeriaStates = Array.isArray(summary?.nigeriaStates)
      ? [...summary.nigeriaStates]
          .sort((a, b) => (b.views || 0) - (a.views || 0))
          .map((s) => ({
            state: s.state,
            primaryCity: s.primaryCity || '',
            cities: Array.isArray(s.cities) ? s.cities : [],
            views: Number(s.views) || 0,
            iwoViews: Number(s.iwoViews) || 0,
            shareOfNigeria: nigeriaTotal > 0 ? Number((((Number(s.views) || 0) / nigeriaTotal) * 100).toFixed(1)) : 0,
          }))
      : [];

    return res.json({
      totalViews,
      periodLabel: summary?.periodLabel || 'Past 12 Months',
      countriesCount: countries.length,
      topCountries: countries.map((c) => ({
        country: c.country,
        code: c.code || 'GL',
        cities: Array.isArray(c.cities) ? c.cities.slice(0, 5) : [],
        views: Number(c.views) || 0,
        share: totalViews > 0 ? Number((((Number(c.views) || 0) / totalViews) * 100).toFixed(1)) : 0,
      })),
      nigeriaStates,
      recentLocations: recentDocs.map((d) => ({
        id: String(d._id),
        city: d.city || d.country || 'Unknown',
        region: d.region || '',
        country: d.country || 'Global',
        code: d.code || 'GL',
        visitedAt: d.visitedAt,
      })),
    });
  } catch (err) {
    console.error('Get analytics summary error:', err);
    return res.status(500).json({ error: 'Failed to load visitor analytics.' });
  }
});

app.post('/api/analytics/visit', async (req, res) => {
  try {
    const db = getDB();
    const timezoneHint = req.body && typeof req.body.timezone === 'string' ? req.body.timezone.trim() : '';
    const loc = await resolveVisitorLocation(req, timezoneHint);
    const now = new Date();

    // Store ONLY location + timestamp (zero IP addresses or personal data)
    await db.collection('visitor_locations').insertOne({
      city: loc.city,
      region: loc.region,
      country: loc.country,
      code: loc.code,
      visitedAt: now,
    });

    const summaryCol = db.collection('analytics_summary');
    const countryUpdate = {
      $inc: { totalViews: 1, 'countries.$.views': 1 },
      $set: { updatedAt: now },
    };
    if (loc.city) {
      countryUpdate.$addToSet = { 'countries.$.cities': loc.city };
    }
    const updatedCountry = await summaryCol.updateOne(
      { _id: 'global', 'countries.country': loc.country },
      countryUpdate
    );

    if (updatedCountry.matchedCount === 0) {
      await summaryCol.updateOne(
        { _id: 'global' },
        {
          $inc: { totalViews: 1 },
          $push: {
            countries: {
              country: loc.country,
              code: loc.code,
              cities: loc.city ? [loc.city] : [],
              views: 1,
            },
          },
          $set: { updatedAt: now },
        },
        { upsert: true }
      );
    }

    if (loc.country === 'Nigeria') {
      const regionLower = `${loc.city || ''} ${loc.region || ''}`.toLowerCase();
      let stateName = 'Ogun & Other States';
      if (regionLower.includes('osun') || regionLower.includes('iwo') || regionLower.includes('osogbo')) {
        stateName = 'Osun State';
      } else if (regionLower.includes('oyo') || regionLower.includes('ibadan')) {
        stateName = 'Oyo State';
      } else if (regionLower.includes('lagos')) {
        stateName = 'Lagos State';
      } else if (regionLower.includes('abuja') || regionLower.includes('fct')) {
        stateName = 'FCT Abuja';
      }
      const incObj = { 'nigeriaStates.$.views': 1 };
      if (regionLower.includes('iwo')) incObj['nigeriaStates.$.iwoViews'] = 1;
      await summaryCol.updateOne(
        { _id: 'global', 'nigeriaStates.state': stateName },
        { $inc: incObj }
      );
    }

    invalidatePrefix('analytics:');
    const updated = await summaryCol.findOne({ _id: 'global' }, { projection: { totalViews: 1 } });
    return res.status(201).json({
      ok: true,
      location: loc,
      totalViews: updated?.totalViews || 843421,
    });
  } catch (err) {
    console.error('Record visit error:', err);
    return res.status(500).json({ error: 'Failed to record visit location.' });
  }
});

// ============================================================================
// Serve Static Frontend Website when present (local/all-in-one deployment),
// or return API status when backend is deployed standalone
// ============================================================================
const siteRoot = path.resolve(__dirname, '..');
const hasFrontend = fs.existsSync(path.join(siteRoot, 'index.html'));

if (hasFrontend) {
  app.use((req, res, next) => {
    const blocked = /^\/(backend|node_modules|\.git|\.vscode|firestore\.rules|\.env)/i;
    if (blocked.test(req.path) || req.path.toLowerCase().includes('node_modules')) {
      return res.status(404).send('Not found');
    }
    return next();
  });

  app.use(express.static(siteRoot));
} else {
  app.get('/', (req, res) => {
    res.json({
      ok: true,
      service: 'Oluwo of Iwoland Backend API',
      health: '/api/health',
    });
  });
}

// Global JSON error handler (e.g. payload too large)
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Uploaded file is too large (max 50MB).' });
  }
  console.error('Unhandled error:', err);
  return res.status(500).json({ error: 'Internal server error.' });
});

// Start server
async function start() {
  try {
    await connectDB();
    console.log(`Connected to MongoDB database: ${process.env.MONGODB_DB || 'oluwo_iwo'}`);
    app.listen(PORT, () => {
      console.log(`Oluwo of Iwoland server running at http://localhost:${PORT}`);
      console.log(`API available at http://localhost:${PORT}/api`);
      console.log(`Admin panel available at http://localhost:${PORT}/admin.html`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

start();
