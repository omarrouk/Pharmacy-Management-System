import mongoose from "mongoose";

export const connectDatabase = async (mongoUri) => {
  await mongoose.connect(mongoUri);
};

export const disconnectDatabase = async () => {
  await mongoose.disconnect();
};

export const getDatabaseHealth = () => ({
  state: mongoose.connection.readyState,
  connected: mongoose.connection.readyState === 1,
});

export const isDatabaseReady = async () => {
  if (!getDatabaseHealth().connected) return false;

  try {
    await mongoose.connection.db.command({ ping: 1 }, { timeoutMS: 1000 });
    return true;
  } catch {
    return false;
  }
};
