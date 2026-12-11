import { buildPairUrl, type DeviceDto, PAIRING_CODE_LENGTH, type PairingCodeResponse } from '@pc-remote/shared';
import type { AppConfig } from '../config.ts';
import type { Db } from '../db.ts';
import type { Device } from '../generated/prisma/client.ts';
import type { Clock } from '../lib/clock.ts';
import { deriveKey, hmacSha256, randomDigits } from '../lib/crypto.ts';
import { invalidCode } from '../lib/errors.ts';
import type { Hub } from '../ws/hub.ts';
import type { AuditService } from './audit.ts';
import type { RequestMeta } from './auth.ts';
import type { DeviceService } from './devices.ts';

/**
 * Pairing: the PC shows a 6-digit code (and QR code); the phone, logged in to the same
 * account, confirms it. Codes are single-use, expire after 5 minutes, are invalidated when
 * a new code is generated, and can only be redeemed by the account that owns the PC.
 */
export class PairingService {
  private readonly key: Buffer;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly hub: Hub,
    private readonly audit: AuditService,
    private readonly devices: DeviceService,
    private readonly config: AppConfig,
  ) {
    this.key = deriveKey(config.jwtSecret, 'pairing-code');
  }

  private hash(code: string): string {
    return hmacSha256(this.key, code);
  }

  async createCode(device: Device, meta: RequestMeta): Promise<PairingCodeResponse> {
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + this.config.pairingCodeTtlSeconds * 1000);

    // Regenerating invalidates any older code for this PC.
    await this.db.pairingCode.updateMany({
      where: { deviceId: device.id, usedAt: null, expiresAt: { gt: now } },
      data: { expiresAt: now },
    });

    for (let attempt = 0; attempt < 20; attempt++) {
      const code = randomDigits(PAIRING_CODE_LENGTH);
      const codeHash = this.hash(code);
      // Avoid two live codes with the same digits (they are looked up by hash).
      const clash = await this.db.pairingCode.findFirst({
        where: { codeHash, usedAt: null, expiresAt: { gt: now } },
        select: { id: true },
      });
      if (clash) continue;
      await this.db.pairingCode.create({
        data: { deviceId: device.id, codeHash, expiresAt, createdAt: now },
      });
      await this.audit.record({
        action: 'device.pairing_code_created',
        userId: device.userId,
        deviceId: device.id,
        ip: meta.ip,
      });
      return {
        code,
        expiresAt: expiresAt.toISOString(),
        ttlSeconds: this.config.pairingCodeTtlSeconds,
        pairUrl: buildPairUrl(this.config.publicWebUrl, code),
        webUrl: this.config.publicWebUrl,
      };
    }
    throw new Error('Could not allocate a unique pairing code');
  }

  /** Redeems a code for one of the user's own devices. */
  async confirm(userId: string, code: string, meta: RequestMeta): Promise<DeviceDto> {
    const now = this.clock.now();
    // Only codes of this user's own, active devices are even considered: another user's
    // code is indistinguishable from a wrong code and is NOT consumed.
    const record = await this.db.pairingCode.findFirst({
      where: {
        codeHash: this.hash(code),
        usedAt: null,
        expiresAt: { gt: now },
        device: { userId, revoked: false },
      },
      include: { device: true },
    });
    if (!record) {
      await this.audit.record({ action: 'pairing.failed', userId, ip: meta.ip });
      throw invalidCode();
    }

    const claimed = await this.db.pairingCode.updateMany({
      where: { id: record.id, usedAt: null },
      data: { usedAt: now },
    });
    if (claimed.count !== 1) throw invalidCode();

    const device = await this.db.device.update({
      where: { id: record.deviceId },
      data: { pairedAt: record.device.pairedAt ?? now, updatedAt: now },
    });
    const dto = this.devices.toDto(device);
    await this.hub.sendToAgent(device.id, { type: 'paired', name: device.name });
    this.hub.broadcastToUser(userId, { type: 'device_updated', device: dto });
    await this.audit.record({ action: 'device.paired', userId, deviceId: device.id, ip: meta.ip });
    return dto;
  }
}
