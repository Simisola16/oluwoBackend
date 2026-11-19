require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const fs = require('fs');
const path = require('path');
const { connectDB, closeDB } = require('../db');

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'oluwo-iwo';
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;
const COLLECTIONS = ['settings', 'news', 'activities', 'gallery', 'messages'];
const FORCE_OVERWRITE = process.argv.includes('--force');
const CONCURRENCY = 5;

function parseFirestoreValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return Boolean(value.booleanValue);
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) return new Date(value.timestampValue);
  if ('stringValue' in value) return value.stringValue;
  if ('bytesValue' in value) return value.bytesValue;
  if ('referenceValue' in value) return value.referenceValue;
  if ('geoPointValue' in value) return value.geoPointValue;
  if ('arrayValue' in value) {
    const values = value.arrayValue.values || [];
    return values.map(parseFirestoreValue);
  }
  if ('mapValue' in value) {
    return parseFirestoreFields(value.mapValue.fields || {});
  }
  return value;
}

function parseFirestoreFields(fields) {
  const result = {};
  if (!fields) return result;
  for (const [key, val] of Object.entries(fields)) {
    result[key] = parseFirestoreValue(val);
  }
  return result;
}

async function fetchAllFirestoreDocs(collectionName) {
  const docs = [];
  let pageToken = '';

  do {
    const url =
      `${FIRESTORE_BASE}/${encodeURIComponent(collectionName)}?pageSize=100` +
      (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');

    const res = await fetch(url);
    const json = await res.json();

    if (!res.ok) {
      throw new Error(
        `Failed to fetch Firestore collection "${collectionName}": ${res.status} ${json.error?.message || ''}`
      );
    }

    if (Array.isArray(json.documents)) {
      docs.push(...json.documents);
    }

    pageToken = json.nextPageToken || '';
  } while (pageToken);

  return docs;
}

async function runWithConcurrency(items, limit, worker) {
  let index = 0;
  async function next() {
    while (index < items.length) {
      const current = index++;
      await worker(items[current], current);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => next());
  await Promise.all(workers);
}

async function runBackup() {
  console.log(`Starting full Firebase (${FIREBASE_PROJECT_ID}) -> MongoDB backup...\n`);

  const db = await connectDB();
  const backupData = {
    source: `firebase:${FIREBASE_PROJECT_ID}`,
    backedUpAt: new Date().toISOString(),
    collections: {},
    summary: {},
  };

  for (const colName of COLLECTIONS) {
    console.log(`Fetching Firestore collection: ${colName}...`);
    const rawDocs = await fetchAllFirestoreDocs(colName);
    const mongoCol = db.collection(colName);

    // Fetch existing firebaseId + firebaseUpdateTime to avoid redundant re-uploads of huge base64 docs
    const existingCursor = mongoCol.find(
      { firebaseId: { $exists: true } },
      { projection: { firebaseId: 1, firebaseUpdateTime: 1 } }
    );
    const existingMap = new Map();
    for await (const doc of existingCursor) {
      existingMap.set(
        doc.firebaseId,
        doc.firebaseUpdateTime ? new Date(doc.firebaseUpdateTime).getTime() : null
      );
    }

    const fieldSet = new Set();
    const parsedList = [];
    const toUpload = [];
    let skipped = 0;
    let upserted = 0;
    let modified = 0;
    let matched = 0;

    for (const rawDoc of rawDocs) {
      const firebaseId = rawDoc.name.split('/').pop();
      const fields = parseFirestoreFields(rawDoc.fields || {});
      Object.keys(fields).forEach((k) => fieldSet.add(k));

      const updateTime = rawDoc.updateTime ? new Date(rawDoc.updateTime) : null;
      const createTime = rawDoc.createTime ? new Date(rawDoc.createTime) : null;

      const docData = {
        ...fields,
        firebaseId,
        firebaseCreateTime: createTime,
        firebaseUpdateTime: updateTime,
        migratedFromFirebaseAt: new Date(),
      };

      if (!docData.createdAt && createTime) {
        docData.createdAt = createTime;
      }

      parsedList.push(docData);

      const existingUpdateMs = existingMap.get(firebaseId);
      const newUpdateMs = updateTime ? updateTime.getTime() : null;
      if (!FORCE_OVERWRITE && existingMap.has(firebaseId) && existingUpdateMs === newUpdateMs) {
        skipped++;
      } else {
        toUpload.push({ firebaseId, docData });
      }
    }

    if (toUpload.length > 0) {
      let done = 0;
      await runWithConcurrency(toUpload, CONCURRENCY, async ({ firebaseId, docData }) => {
        const filter = colName === 'settings' ? { _id: firebaseId } : { firebaseId };
        const result = await mongoCol.updateOne(filter, { $set: docData }, { upsert: true });
        if (result.upsertedCount) upserted += result.upsertedCount;
        if (result.modifiedCount) modified += result.modifiedCount;
        if (result.matchedCount) matched += result.matchedCount;
        done++;
        if (done % 10 === 0 || done === toUpload.length) {
          console.log(`    ${colName}: uploaded ${done}/${toUpload.length}...`);
        }
      });
    }

    const mongoCount = await mongoCol.countDocuments();
    backupData.collections[colName] = parsedList;
    backupData.summary[colName] = {
      firebaseCount: rawDocs.length,
      mongoTotalCount: mongoCount,
      upserted,
      matched,
      modified,
      skippedUnchanged: skipped,
      fields: Array.from(fieldSet),
    };

    console.log(
      `  -> ${colName}: Firebase=${rawDocs.length}, MongoDB=${mongoCount} (inserted=${upserted}, updated=${modified}, unchanged=${skipped}) | fields: [${Array.from(fieldSet).join(', ')}]`
    );
  }

  // Record backup audit log inside MongoDB
  await db.collection('migration_backups').insertOne({
    source: `firebase:${FIREBASE_PROJECT_ID}`,
    backedUpAt: new Date(),
    summary: backupData.summary,
    status: 'completed',
  });

  // Save a local JSON backup snapshot in backend/backups/
  const backupsDir = path.join(__dirname, '..', 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const backupFilePath = path.join(backupsDir, 'firebase-backup-latest.json');
  fs.writeFileSync(backupFilePath, JSON.stringify(backupData, null, 2), 'utf8');

  const sizeMB = (fs.statSync(backupFilePath).size / (1024 * 1024)).toFixed(2);
  console.log(`\nLocal JSON backup saved to: ${backupFilePath} (${sizeMB} MB)`);
  console.log('Firebase -> MongoDB backup completed successfully!');
}

runBackup()
  .catch((err) => {
    console.error('Backup failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDB();
  });
