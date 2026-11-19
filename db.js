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

  // Ensure helpful indexes exist
  await Promise.all([
    db.collection('news').createIndex({ createdAt: -1 }),
    db.collection('activities').createIndex({ createdAt: -1 }),
    db.collection('gallery').createIndex({ createdAt: -1 }),
    db.collection('messages').createIndex({ createdAt: -1 }),
    db.collection('admins').createIndex({ email: 1 }, { unique: true }),
  ]);

  await seedDefaultAdmin(db);

  return db;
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
