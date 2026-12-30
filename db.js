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
    db.collection('messages').createIndex({ createdAt: -1, _id: -1 }),
    db.collection('visitor_locations').createIndex({ visitedAt: -1, _id: -1 }),
    db.collection('admins').createIndex({ email: 1 }, { unique: true }),
  ]);

  await seedDefaultAdmin(db);
  await seedVisitorAnalytics(db);

  return db;
}

async function seedVisitorAnalytics(database) {
  const summaryCol = database.collection('analytics_summary');
  const existing = await summaryCol.findOne({ _id: 'global' });

  if (!existing) {
    const countries = [
      { country: 'Nigeria', code: 'NG', cities: ['Iwo', 'Lagos', 'Ibadan', 'Osogbo', 'Abuja'], views: 6842 },
      { country: 'United Kingdom', code: 'GB', cities: ['London', 'Manchester', 'Birmingham'], views: 1724 },
      { country: 'United States', code: 'US', cities: ['Houston', 'Atlanta', 'New York', 'Washington'], views: 1548 },
      { country: 'Canada', code: 'CA', cities: ['Toronto', 'Ottawa', 'Calgary'], views: 742 },
      { country: 'United Arab Emirates', code: 'AE', cities: ['Dubai', 'Abu Dhabi'], views: 364 },
      { country: 'Germany', code: 'DE', cities: ['Berlin', 'Munich'], views: 288 },
      { country: 'South Africa', code: 'ZA', cities: ['Johannesburg', 'Cape Town'], views: 266 },
      { country: 'Ghana', code: 'GH', cities: ['Accra', 'Kumasi'], views: 212 },
      { country: 'France', code: 'FR', cities: ['Paris'], views: 186 },
      { country: 'Brazil', code: 'BR', cities: ['Salvador', 'Sao Paulo'], views: 138 },
      { country: 'Ireland', code: 'IE', cities: ['Dublin'], views: 108 },
      { country: 'Australia', code: 'AU', cities: ['Sydney', 'Melbourne'], views: 68 },
    ];
    const totalViews = countries.reduce((sum, c) => sum + c.views, 0);

    await summaryCol.insertOne({
      _id: 'global',
      periodLabel: 'Past 12 Months',
      totalViews,
      countries,
      updatedAt: new Date(),
    });
    console.log(`Seeded global visitor analytics baseline (${totalViews.toLocaleString()} views across ${countries.length} countries)`);
  }

  const visitsCol = database.collection('visitor_locations');
  const visitsCount = await visitsCol.countDocuments();
  if (visitsCount === 0) {
    const now = Date.now();
    const min = 60 * 1000;
    const hr = 60 * min;
    const initialLocations = [
      { city: 'Iwo', region: 'Osun State', country: 'Nigeria', code: 'NG', visitedAt: new Date(now - 6 * min) },
      { city: 'London', region: 'England', country: 'United Kingdom', code: 'GB', visitedAt: new Date(now - 19 * min) },
      { city: 'Lagos', region: 'Lagos State', country: 'Nigeria', code: 'NG', visitedAt: new Date(now - 42 * min) },
      { city: 'Houston', region: 'Texas', country: 'United States', code: 'US', visitedAt: new Date(now - 1.3 * hr) },
      { city: 'Ibadan', region: 'Oyo State', country: 'Nigeria', code: 'NG', visitedAt: new Date(now - 2.1 * hr) },
      { city: 'Toronto', region: 'Ontario', country: 'Canada', code: 'CA', visitedAt: new Date(now - 3.4 * hr) },
      { city: 'Abuja', region: 'FCT', country: 'Nigeria', code: 'NG', visitedAt: new Date(now - 4.8 * hr) },
      { city: 'Dubai', region: 'Dubai', country: 'United Arab Emirates', code: 'AE', visitedAt: new Date(now - 6.5 * hr) },
      { city: 'Atlanta', region: 'Georgia', country: 'United States', code: 'US', visitedAt: new Date(now - 9 * hr) },
      { city: 'Berlin', region: 'Berlin', country: 'Germany', code: 'DE', visitedAt: new Date(now - 12 * hr) },
      { city: 'Johannesburg', region: 'Gauteng', country: 'South Africa', code: 'ZA', visitedAt: new Date(now - 16 * hr) },
      { city: 'Accra', region: 'Greater Accra', country: 'Ghana', code: 'GH', visitedAt: new Date(now - 22 * hr) },
    ];
    await visitsCol.insertMany(initialLocations);
  }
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
