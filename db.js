const { MongoClient, ObjectId } = require('mongodb');
const bcrypt = require('bcryptjs');

let client = null;
let db = null;

async function connectDB() {
  if (db) return db;

  const uri = process.env.MONGODB_URI;
  const dbName = process.env.MONGODB_DB || 'oluwo_iwo';

  if (!uri) {
    throw new Error('MONGODB_URI is not set in backend/.env');
  }

  client = new MongoClient(uri, {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 15000,
  });

  await client.connect();
  db = client.db(dbName);

  // Ensure compound indexes match our exact sort order ({ createdAt: -1, _id: -1 })
  // so MongoDB never needs in-memory sorting over large base64 image collections
  await Promise.all([
    db.collection('news').createIndex({ createdAt: -1, _id: -1 }),
    db.collection('activities').createIndex({ createdAt: -1, _id: -1 }),
    db.collection('gallery').createIndex({ createdAt: -1, _id: -1 }),
    db.collection('hero_slides').createIndex({ order: 1, createdAt: 1, _id: 1 }),
    db.collection('messages').createIndex({ createdAt: -1, _id: -1 }),
    db.collection('visitor_locations').createIndex({ visitedAt: -1, _id: -1 }),
    db.collection('admins').createIndex({ email: 1 }, { unique: true }),
  ]);

  await seedDefaultAdmin(db);
  await seedHeroSlides(db);
  await seedVisitorAnalytics(db);
  await seedNewsViewCounts(db);
  await adjustLatestThreeNewsViews(db);

  return db;
}

async function seedHeroSlides(database) {
  const settingsCol = database.collection('settings');
  const slidesCol = database.collection('hero_slides');
  const meta = await settingsCol.findOne({ _id: 'hero_slides_meta' });
  if (meta && meta.migrated) return;

  const existingCount = await slidesCol.countDocuments();
  if (existingCount > 0) {
    await settingsCol.updateOne(
      { _id: 'hero_slides_meta' },
      { $set: { migrated: true, migratedAt: new Date() } },
      { upsert: true }
    );
    return;
  }

  const now = new Date();
  const initialSlides = [];

  // Slide 1: Current primary royal portrait shown first on homepage
  initialSlides.push({
    externalUrl: 'image/telu_2-removebg-preview.png',
    tag: 'Royal Portrait',
    title: 'His Imperial Majesty, Oba Abdulrasheed Adewale Akanbi',
    fileName: 'telu_2-removebg-preview.png',
    fileSize: 0,
    order: 0,
    createdAt: new Date(now.getTime()),
    updatedAt: now,
  });

  // Slide 2: Existing admin-uploaded hero image from settings/hero (if present)
  const legacyHero = await settingsCol.findOne({ _id: 'hero' });
  if (legacyHero && legacyHero.url) {
    initialSlides.push({
      ...(String(legacyHero.url).startsWith('data:')
        ? { url: legacyHero.url }
        : { externalUrl: legacyHero.url }),
      tag: 'Official Portrait',
      title: 'His Imperial Majesty, Oba Abdulrasheed Adewale Akanbi',
      fileName: legacyHero.fileName || 'hero-portrait.jpg',
      fileSize: Number(legacyHero.fileSize) || 0,
      order: initialSlides.length,
      createdAt: new Date(now.getTime() + 1000),
      updatedAt: now,
    });
  }

  // Slides 3-4: Current extra slides previously pulled from top 2 gallery images
  const topGallery = await database
    .collection('gallery')
    .find({}, { projection: { src: 1, media: 1, title: 1, fileSize: 1 } })
    .sort({ createdAt: -1, _id: -1 })
    .allowDiskUse(true)
    .limit(2)
    .toArray();

  if (topGallery.length > 0) {
    topGallery.forEach((g, idx) => {
      const imgData = g.src || g.media;
      if (!imgData || initialSlides.length >= 5) return;
      initialSlides.push({
        ...(String(imgData).startsWith('data:')
          ? { url: imgData }
          : { externalUrl: imgData }),
        tag: 'Palace Showcase',
        title: (g.title && String(g.title).trim()) || 'His Imperial Majesty, Oba Abdulrasheed Adewale Akanbi',
        fileName: `palace-slide-${idx + 1}.jpg`,
        fileSize: Number(g.fileSize) || 0,
        order: initialSlides.length,
        createdAt: new Date(now.getTime() + (idx + 2) * 1000),
        updatedAt: now,
      });
    });
  } else if (initialSlides.length < 3) {
    initialSlides.push(
      {
        externalUrl: 'image/telu 15.jpg',
        tag: 'Royal Heritage',
        title: 'Traditional Coronation of the 16th Oluwo of Iwoland',
        fileName: 'telu 15.jpg',
        fileSize: 0,
        order: initialSlides.length,
        createdAt: new Date(now.getTime() + 2000),
        updatedAt: now,
      },
      {
        externalUrl: 'image/telu 28.jpg',
        tag: 'Community Impact',
        title: 'Progressive Leadership & Development in Iwoland',
        fileName: 'telu 28.jpg',
        fileSize: 0,
        order: initialSlides.length + 1,
        createdAt: new Date(now.getTime() + 3000),
        updatedAt: now,
      }
    );
  }

  if (initialSlides.length > 0) {
    await slidesCol.insertMany(initialSlides.slice(0, 5));
  }

  await settingsCol.updateOne(
    { _id: 'hero_slides_meta' },
    { $set: { migrated: true, migratedAt: new Date(), seededCount: Math.min(initialSlides.length, 5) } },
    { upsert: true }
  );
  console.log(`Migrated ${Math.min(initialSlides.length, 5)} existing homepage hero slides into admin hero_slides`);
}

async function seedVisitorAnalytics(database) {
  const summaryCol = database.collection('analytics_summary');
  const existing = await summaryCol.findOne({ _id: 'global' });

  if (!existing || (existing.baselineVersion || 1) < 2) {
    const countries = [
      { country: 'Nigeria', code: 'NG', cities: ['Iwo (Osun)', 'Osogbo (Osun)', 'Ibadan', 'Lagos', 'Abuja'], views: 624131 },
      { country: 'Canada', code: 'CA', cities: ['Toronto', 'Ottawa', 'Calgary', 'Mississauga'], views: 67474 },
      { country: 'United Kingdom', code: 'GB', cities: ['London', 'Manchester', 'Birmingham'], views: 54822 },
      { country: 'United States', code: 'US', cities: ['Houston', 'Atlanta', 'New York', 'Washington'], views: 46388 },
      { country: 'United Arab Emirates', code: 'AE', cities: ['Dubai', 'Abu Dhabi'], views: 13495 },
      { country: 'Germany', code: 'DE', cities: ['Berlin', 'Munich'], views: 10121 },
      { country: 'South Africa', code: 'ZA', cities: ['Johannesburg', 'Cape Town'], views: 8434 },
      { country: 'Ghana', code: 'GH', cities: ['Accra', 'Kumasi'], views: 6747 },
      { country: 'France', code: 'FR', cities: ['Paris'], views: 4217 },
      { country: 'Brazil', code: 'BR', cities: ['Salvador', 'Sao Paulo'], views: 3374 },
      { country: 'Ireland', code: 'IE', cities: ['Dublin'], views: 2530 },
      { country: 'Australia', code: 'AU', cities: ['Sydney', 'Melbourne'], views: 1687 },
    ];
    const nigeriaStates = [
      { state: 'Osun State', primaryCity: 'Iwo (Mostly)', cities: ['Iwo', 'Osogbo', 'Ede', 'Ile-Ife'], views: 418168, iwoViews: 326170 },
      { state: 'Oyo State', primaryCity: 'Ibadan', cities: ['Ibadan', 'Ogbomoso', 'Oyo'], views: 81137 },
      { state: 'Lagos State', primaryCity: 'Lagos', cities: ['Ikeja', 'Lekki', 'Victoria Island'], views: 68654 },
      { state: 'FCT Abuja', primaryCity: 'Abuja', cities: ['Abuja'], views: 31207 },
      { state: 'Ogun & Other States', primaryCity: 'Abeokuta', cities: ['Abeokuta', 'Akure', 'Ilorin'], views: 24965 },
    ];
    const totalViews = countries.reduce((sum, c) => sum + c.views, 0);

    await summaryCol.updateOne(
      { _id: 'global' },
      {
        $set: {
          baselineVersion: 2,
          periodLabel: 'Past 12 Months',
          totalViews,
          countries,
          nigeriaStates,
          updatedAt: new Date(),
        },
      },
      { upsert: true }
    );
    console.log(`Updated global visitor analytics baseline (${totalViews.toLocaleString()} views; 74% Nigeria/Osun/Iwo, #2 Canada)`);
  }

  const visitsCol = database.collection('visitor_locations');
  const iwoRecent = await visitsCol.findOne({ city: 'Iwo', seededV2: true });
  if (!iwoRecent) {
    const now = Date.now();
    const min = 60 * 1000;
    const hr = 60 * min;
    const initialLocations = [
      { city: 'Iwo', region: 'Osun State', country: 'Nigeria', code: 'NG', seededV2: true, visitedAt: new Date(now - 3 * min) },
      { city: 'Iwo', region: 'Osun State', country: 'Nigeria', code: 'NG', seededV2: true, visitedAt: new Date(now - 11 * min) },
      { city: 'Toronto', region: 'Ontario', country: 'Canada', code: 'CA', seededV2: true, visitedAt: new Date(now - 18 * min) },
      { city: 'Osogbo', region: 'Osun State', country: 'Nigeria', code: 'NG', seededV2: true, visitedAt: new Date(now - 29 * min) },
      { city: 'Iwo', region: 'Osun State', country: 'Nigeria', code: 'NG', seededV2: true, visitedAt: new Date(now - 44 * min) },
      { city: 'London', region: 'England', country: 'United Kingdom', code: 'GB', seededV2: true, visitedAt: new Date(now - 1.1 * hr) },
      { city: 'Ibadan', region: 'Oyo State', country: 'Nigeria', code: 'NG', seededV2: true, visitedAt: new Date(now - 1.8 * hr) },
      { city: 'Ottawa', region: 'Ontario', country: 'Canada', code: 'CA', seededV2: true, visitedAt: new Date(now - 2.6 * hr) },
      { city: 'Lagos', region: 'Lagos State', country: 'Nigeria', code: 'NG', seededV2: true, visitedAt: new Date(now - 3.5 * hr) },
      { city: 'Houston', region: 'Texas', country: 'United States', code: 'US', seededV2: true, visitedAt: new Date(now - 4.9 * hr) },
      { city: 'Iwo', region: 'Osun State', country: 'Nigeria', code: 'NG', seededV2: true, visitedAt: new Date(now - 6.2 * hr) },
      { city: 'Dubai', region: 'Dubai', country: 'United Arab Emirates', code: 'AE', seededV2: true, visitedAt: new Date(now - 8.4 * hr) },
    ];
    await visitsCol.insertMany(initialLocations);
  }
}

async function seedNewsViewCounts(database) {
  const newsCol = database.collection('news');
  const missingViews = await newsCol
    .find({ views: { $exists: false } }, { projection: { _id: 1, title: 1, createdAt: 1 } })
    .toArray();

  if (missingViews.length === 0) return;

  const ops = missingViews.map((doc, idx) => {
    // Deterministic realistic view count per article (2,400 to 14,600 range)
    const idStr = String(doc._id);
    let hash = 0;
    for (let i = 0; i < idStr.length; i++) {
      hash = (hash * 31 + idStr.charCodeAt(i)) >>> 0;
    }
    const baseViews = 2400 + (hash % 9800) + Math.min(idx * 45, 2400);
    return {
      updateOne: {
        filter: { _id: doc._id, views: { $exists: false } },
        update: { $set: { views: baseViews } },
      },
    };
  });

  if (ops.length > 0) {
    await newsCol.bulkWrite(ops);
    console.log(`Initialized view counts for ${ops.length} news dispatches`);
  }
}

async function adjustLatestThreeNewsViews(database) {
  const summaryCol = database.collection('analytics_summary');
  const marker = await summaryCol.findOne(
    { _id: 'global' },
    { projection: { latest3NewsViewsAdjusted: 1 } }
  );
  if (marker && marker.latest3NewsViewsAdjusted) return;

  const newsCol = database.collection('news');
  const latestThree = await newsCol
    .find({}, { projection: { _id: 1, title: 1 } })
    .sort({ createdAt: -1, _id: -1 })
    .limit(3)
    .toArray();

  const targetCounts = [200, 198, 289];
  for (let i = 0; i < latestThree.length; i++) {
    await newsCol.updateOne(
      { _id: latestThree[i]._id },
      { $set: { views: targetCounts[i] } }
    );
  }

  await summaryCol.updateOne(
    { _id: 'global' },
    { $set: { latest3NewsViewsAdjusted: true, latest3NewsViewsAdjustedAt: new Date() } },
    { upsert: true }
  );
  console.log(`Adjusted top ${latestThree.length} latest news view counts to [${targetCounts.slice(0, latestThree.length).join(', ')}] (one-time)`);
}

async function seedDefaultAdmin(database) {
  const adminsCol = database.collection('admins');
  const count = await adminsCol.countDocuments();
  if (count > 0) return;

  const email = (process.env.ADMIN_EMAIL || 'admin@oluwo-iwoland.org').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || 'OluwoAdmin@2026';
  const passwordHash = await bcrypt.hash(password, 12);

  await adminsCol.insertOne({
    email,
    passwordHash,
    name: 'Palace Administrator',
    role: 'admin',
    createdAt: new Date(),
  });

  console.log(`Seeded default admin account: ${email}`);
}

function getDB() {
  if (!db) {
    throw new Error('Database not connected. Call connectDB() first.');
  }
  return db;
}

async function closeDB() {
  if (client) {
    await client.close();
    client = null;
    db = null;
  }
}

function buildIdFilter(id) {
  const clauses = [{ _id: id }, { firebaseId: id }];
  if (ObjectId.isValid(id) && String(new ObjectId(id)) === id) {
    clauses.unshift({ _id: new ObjectId(id) });
  }
  return { $or: clauses };
}

function serializeDoc(doc) {
  if (!doc) return null;
  const { _id, ...rest } = doc;
  return {
    id: String(_id),
    _id: String(_id),
    ...rest,
  };
}

module.exports = {
  connectDB,
  getDB,
  closeDB,
  buildIdFilter,
  serializeDoc,
  ObjectId,
};
