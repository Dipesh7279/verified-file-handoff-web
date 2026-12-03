const mongoose = require('mongoose');

async function connectDatabase(uri) {
  const connection = mongoose.createConnection(uri, {
    serverSelectionTimeoutMS: 5000,
    bufferCommands: false,
  });

  try {
    await connection.asPromise();
  } catch {
    await connection.destroy().catch(() => {});
    throw new Error('Could not connect to MongoDB. Check MONGODB_URI and that the database is running.');
  }

  connection.on('error', () => console.error('MongoDB reported a connection error.'));
  return connection;
}

module.exports = { connectDatabase };
