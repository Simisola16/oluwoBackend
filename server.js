require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const { connectDB, getDB, buildIdFilter, serializeDoc } = require('./db');
const { signAdminToken, requireAdmin } = require('./middleware/auth');

const app = express();
const PORT = Number(process.env.PORT) || 5000;

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Helper to parse optional ?limit=N query parameter
function parseLimit(queryLimit) {
  if (!queryLimit) return 0;
  const n = parseInt(queryLimit, 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 500) : 0;
}

function parseSafeDate(value) {
  if (!value) return new Date();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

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
// Settings / Hero Image Routes
// ============================================================================
app.get('/api/settings/hero', async (req, res) => {
  try {
    const db = getDB();
    const doc = await db.collection('settings').findOne({ _id: 'hero' });
    if (!doc) {
      return res.json({ exists: false, data: null });
    }
    return res.json({ exists: true, data: serializeDoc(doc) });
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

    const saved = await db.collection('settings').findOne({ _id: 'hero' });
    return res.json({ ok: true, data: serializeDoc(saved) });
  } catch (err) {
    console.error('Update hero error:', err);
    return res.status(500).json({ error: 'Failed to update hero image.' });
  }
});

app.delete('/api/settings/hero', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    await db.collection('settings').deleteOne({ _id: 'hero' });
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
    const db = getDB();
    const col = db.collection('news');
    const limit = parseLimit(req.query.limit);

    let cursor = col.find({}).sort({ createdAt: -1, _id: -1 });
    if (limit > 0) cursor = cursor.limit(limit);

    const [docs, total] = await Promise.all([cursor.toArray(), col.countDocuments()]);
    return res.json({ items: docs.map(serializeDoc), total });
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
      createdAt: now,
      updatedAt: now,
    };

    const result = await db.collection('news').insertOne(newDoc);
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
    const existing = await db.collection('news').findOne(filter);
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
    const updated = await db.collection('news').findOne({ _id: existing._id });
    return res.json({ ok: true, data: serializeDoc(updated) });
  } catch (err) {
    console.error('Update news error:', err);
    return res.status(500).json({ error: 'Failed to update news item.' });
  }
});

app.delete('/api/news/:id', requireAdmin, async (req, res) => {
  try {
    const db = getDB();
    const result = await db.collection('news').deleteOne(buildIdFilter(req.params.id));
    if (result.deletedCount === 0) {
      return res.status(404).json({ error: 'News item not found.' });
    }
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
    const db = getDB();
    const col = db.collection('activities');
    const limit = parseLimit(req.query.limit);
    const query = {};
    if (req.query.status && ['upcoming', 'past'].includes(req.query.status)) {
      query.status = req.query.status;
    }

    let cursor = col.find(query).sort({ createdAt: -1, _id: -1 });
    if (limit > 0) cursor = cursor.limit(limit);

    const [docs, total] = await Promise.all([cursor.toArray(), col.countDocuments(query)]);
    return res.json({ items: docs.map(serializeDoc), total });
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
      createdAt: now,
      updatedAt: now,
    };

    const result = await db.collection('activities').insertOne(newDoc);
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
    const existing = await db.collection('activities').findOne(filter);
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
    const updated = await db.collection('activities').findOne({ _id: existing._id });
    return res.json({ ok: true, data: serializeDoc(updated) });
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
    const db = getDB();
    const col = db.collection('gallery');
    const limit = parseLimit(req.query.limit);

    let cursor = col.find({}).sort({ createdAt: -1, _id: -1 });
    if (limit > 0) cursor = cursor.limit(limit);

    const [docs, total] = await Promise.all([cursor.toArray(), col.countDocuments()]);
    return res.json({ items: docs.map(serializeDoc), total });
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
    const docs = await col.find({}).sort({ createdAt: -1, _id: -1 }).toArray();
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
