import "dotenv/config";

export const positiveIntEnvironment = (name, fallback, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) => {
  const source = process.env[name];
  const value = source === undefined ? fallback : Number(source);

  if (!Number.isSafeInteger(value) || value < min || value > max || source?.trim() === "") {
    throw new Error(`${name} must be an integer from ${min} to ${max}.`);
  }

  return value;
};
