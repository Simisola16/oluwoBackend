require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const bcrypt = require('bcryptjs');
const { connectDB, closeDB } = require('../db');

async function main() {
  const emailArg = process.argv[2];
  const passwordArg = process.argv[3];

  if (!emailArg || !passwordArg) {
    console.log('Usage: npm run admin:set -- <email> <password>');
    console.log('Example: npm run admin:set -- admin@oluwo-iwoland.org MyStrongPassword123');
    process.exit(1);
  }

  const email = emailArg.trim().toLowerCase();
  if (passwordArg.length < 6) {
    console.error('Error: Password must be at least 6 characters.');
    process.exit(1);
  }

  const db = await connectDB();
  const passwordHash = await bcrypt.hash(passwordArg, 12);

  await db.collection('admins').updateOne(
    { email },
    {
      $set: {
        email,
        passwordHash,
        name: 'Palace Administrator',
        role: 'admin',
        updatedAt: new Date(),
      },
      $setOnInsert: {
        createdAt: new Date(),
      },
    },
    { upsert: true }
  );

  console.log(`Admin account "${email}" created/updated successfully in MongoDB.`);
}

main()
  .catch((err) => {
    console.error('Failed to update admin:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeDB();
  });
