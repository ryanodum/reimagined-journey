import { crc32 } from 'node:zlib';
/** ZIP64 with UTF-8 paths. File data and directory records are emitted separately. */
export class PortableZip {
  private offset = 0n;
  private directory: Buffer[] = [];
  private write: (bytes: Buffer) => Promise<void>;
  constructor(write: (bytes: Buffer) => Promise<void>) {
    this.write = write;
  }
  private async emit(data: Buffer) {
    await this.write(data);
    this.offset += BigInt(data.length);
  }
  async entry(path: string, body: Buffer) {
    const name = Buffer.from(path, 'utf8'),
      bytes = BigInt(body.length),
      start = this.offset,
      crc = crc32(body);
    if (
      !name.length ||
      name.length > 65535 ||
      name.includes(0) ||
      path.startsWith('/') ||
      path.split('/').some((s) => s === '.' || s === '..' || s === '')
    )
      throw new Error('Invalid archive entry path.');
    const local = Buffer.alloc(30),
      le = Buffer.alloc(20);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(45, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(0xffffffff, 18);
    local.writeUInt32LE(0xffffffff, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(le.length, 28);
    le.writeUInt16LE(1);
    le.writeUInt16LE(16, 2);
    le.writeBigUInt64LE(bytes, 4);
    le.writeBigUInt64LE(bytes, 12);
    await this.emit(Buffer.concat([local, name, le]));
    await this.emit(body);
    const central = Buffer.alloc(46),
      ce = Buffer.alloc(28);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(45, 4);
    central.writeUInt16LE(45, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(0xffffffff, 20);
    central.writeUInt32LE(0xffffffff, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(ce.length, 30);
    central.writeUInt32LE(0xffffffff, 42);
    ce.writeUInt16LE(1);
    ce.writeUInt16LE(24, 2);
    ce.writeBigUInt64LE(bytes, 4);
    ce.writeBigUInt64LE(bytes, 12);
    ce.writeBigUInt64LE(start, 20);
    this.directory.push(Buffer.concat([central, name, ce]));
  }
  async finish() {
    const base = this.offset,
      count = BigInt(this.directory.length);
    for (const item of this.directory) await this.emit(item);
    const endOffset = this.offset,
      end = Buffer.alloc(56),
      locator = Buffer.alloc(20),
      classic = Buffer.alloc(22);
    end.writeUInt32LE(0x06064b50);
    end.writeBigUInt64LE(44n, 4);
    end.writeUInt16LE(45, 12);
    end.writeUInt16LE(45, 14);
    end.writeBigUInt64LE(count, 24);
    end.writeBigUInt64LE(count, 32);
    end.writeBigUInt64LE(endOffset - base, 40);
    end.writeBigUInt64LE(base, 48);
    locator.writeUInt32LE(0x07064b50);
    locator.writeBigUInt64LE(endOffset, 8);
    locator.writeUInt32LE(1, 16);
    classic.writeUInt32LE(0x06054b50);
    classic.writeUInt16LE(0xffff, 8);
    classic.writeUInt16LE(0xffff, 10);
    classic.writeUInt32LE(0xffffffff, 12);
    classic.writeUInt32LE(0xffffffff, 16);
    await this.emit(Buffer.concat([end, locator, classic]));
    return this.offset;
  }
}
