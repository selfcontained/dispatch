import {
  createHash,
  createPrivateKey,
  randomUUID,
  X509Certificate,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";

/** The runner CA key this database names is not on disk; never replaced silently. */
export class RunnerAuthorityKeyMissing extends Error {}

/** Whether `key` (PEM) is the private key of `cert` (PEM). Never throws. */
export function keyMatches(cert: string, key: string | null | undefined) {
  if (!key) return false;
  try {
    return new X509Certificate(cert).checkPrivateKey(createPrivateKey(key));
  } catch {
    return false;
  }
}

/**
 * Private keys of the runner authority, kept as 0600 files in a 0700
 * directory beside the install's other TLS state (never in the database).
 *
 * The CA key is content-addressed by its certificate's public key, so a file
 * is only ever written for the CA it belongs to: a crash before the database
 * records a new CA, or a restore pairing these files with an older or newer
 * database, can leave an unused file but never overwrites the one a database
 * names. The listener key is disposable (the CA can always re-issue it), so
 * it lives in one file replaced on renewal.
 */
export class AuthorityKeys {
  constructor(readonly directory: string) {}

  private prepare() {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.directory);
    if (!info.isDirectory())
      throw new Error(
        `Runner key directory ${this.directory} is not a directory.`
      );
    if ((info.mode & 0o077) !== 0) chmodSync(this.directory, 0o700);
  }

  caPath(cert: string) {
    const spki = new X509Certificate(cert).publicKey.export({
      type: "spki",
      format: "der",
    });
    const id = createHash("sha256").update(spki).digest("hex");
    return path.join(this.directory, `ca-${id}.key.pem`);
  }

  serverPath() {
    return path.join(this.directory, "server.key.pem");
  }

  private read(file: string) {
    let key: string;
    try {
      key = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    // A directory restored by hand (cp under umask 022) is made private again.
    if ((lstatSync(this.directory).mode & 0o077) !== 0)
      chmodSync(this.directory, 0o700);
    if ((lstatSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
    return key;
  }

  /** Write atomically (0600), then prove the file reads back as `cert`'s key. */
  private write(file: string, cert: string, key: string) {
    if (!keyMatches(cert, key))
      throw new Error(
        "Refusing to store a key that does not match its certificate."
      );
    this.prepare();
    const stage = path.join(this.directory, `.${randomUUID()}.tmp`);
    try {
      const fd = openSync(stage, "wx", 0o600);
      try {
        writeSync(fd, key);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(stage, file);
    } finally {
      rmSync(stage, { force: true });
    }
    const directory = openSync(this.directory, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    if (!keyMatches(cert, this.read(file)))
      throw new Error(`Runner key file ${file} did not read back intact.`);
  }

  /** The CA key for `cert`, or undefined when no intact file holds it. */
  readCa(cert: string) {
    const key = this.read(this.caPath(cert));
    return keyMatches(cert, key) ? key : undefined;
  }

  /** Store `cert`'s CA key; an intact existing file is left untouched. */
  writeCa(cert: string, key: string) {
    if (this.readCa(cert) === undefined)
      this.write(this.caPath(cert), cert, key);
  }

  /** The listener key for `cert`, or undefined (then re-issue the listener). */
  readServer(cert: string) {
    const key = this.read(this.serverPath());
    return keyMatches(cert, key) ? key : undefined;
  }

  writeServer(cert: string, key: string) {
    if (this.readServer(cert) === undefined)
      this.write(this.serverPath(), cert, key);
  }
}
