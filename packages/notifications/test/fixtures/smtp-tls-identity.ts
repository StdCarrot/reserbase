import { generateKeyPairSync, sign } from "node:crypto";

function der(tag: number, ...values: readonly Buffer[]) {
  const body = Buffer.concat(values);
  if (body.length < 128) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  if (body.length < 256) return Buffer.concat([Buffer.from([tag, 0x81, body.length]), body]);
  return Buffer.concat([
    Buffer.from([tag, 0x82, body.length >> 8, body.length & 0xff]),
    body,
  ]);
}

const sequence = (...values: readonly Buffer[]) => der(0x30, ...values);
const identifier = (...bytes: readonly number[]) => der(0x06, Buffer.from(bytes));

export function createSmtpTlsIdentity() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ecdsaWithSha256 = sequence(identifier(0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02));
  const name = sequence(der(0x31, sequence(
    identifier(0x55, 0x04, 0x03),
    der(0x0c, Buffer.from("localhost", "ascii")),
  )));
  const validity = sequence(
    der(0x17, Buffer.from("200101000000Z", "ascii")),
    der(0x17, Buffer.from("491231235959Z", "ascii")),
  );
  const subjectAlternativeName = sequence(
    identifier(0x55, 0x1d, 0x11),
    der(0x04, sequence(
      der(0x82, Buffer.from("localhost", "ascii")),
      der(0x87, Buffer.from([127, 0, 0, 1])),
    )),
  );
  const ca = der(0x01, Buffer.from([0xff]));
  const basicConstraints = sequence(identifier(0x55, 0x1d, 0x13), ca, der(0x04, sequence(ca)));
  const tbsCertificate = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, Buffer.from([1])),
    ecdsaWithSha256,
    name,
    validity,
    name,
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(basicConstraints, subjectAlternativeName)),
  );
  const certificate = sequence(
    tbsCertificate,
    ecdsaWithSha256,
    der(0x03, Buffer.from([0]), sign("sha256", tbsCertificate, privateKey)),
  );
  const base64 = certificate.toString("base64").match(/.{1,64}/gu)!.join("\n");
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${base64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}
