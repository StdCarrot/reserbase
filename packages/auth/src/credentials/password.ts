import argon2 from "argon2";

export const PASSWORD_HASH_PARAMETERS = Object.freeze({
  memoryCost: 19_456,
  parallelism: 1,
  timeCost: 2,
});

const minimumPasswordCharacters = 12;
const maximumPasswordCharacters = 1_024;

function validatePassword(password: string) {
  if (
    typeof password !== "string"
    || Array.from(password).length < minimumPasswordCharacters
    || Array.from(password).length > maximumPasswordCharacters
  ) {
    throw new TypeError(
      "Password must contain 12 through 1024 characters.",
    );
  }
  return password;
}

export async function hashPassword(password: string) {
  return argon2.hash(validatePassword(password), {
    type: argon2.argon2id,
    version: 0x13,
    ...PASSWORD_HASH_PARAMETERS,
  });
}

export async function verifyPassword(
  encodedHash: string,
  password: string,
) {
  if (
    typeof password !== "string"
    || Array.from(password).length > maximumPasswordCharacters
    || typeof encodedHash !== "string"
    || !encodedHash.startsWith("$argon2id$")
    || encodedHash.length > 2_048
  ) {
    return false;
  }
  try {
    return await argon2.verify(encodedHash, password);
  } catch {
    return false;
  }
}
