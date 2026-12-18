import type { Prisma } from '@/generated/prisma/client';
import { db } from './db';

export type BusinessCodeKind =
  | 'PRODUCT'
  | 'CRAFT'
  | 'PARTY'
  | 'MATERIAL'
  | 'WAREHOUSE'
  | 'LOCATION';

type CodeSpec = {
  prefix: string;
  separator: '-' | '_';
  width: number;
};

const CODE_SPECS: Record<BusinessCodeKind, CodeSpec> = {
  PRODUCT: { prefix: 'PRD', separator: '-', width: 6 },
  CRAFT: { prefix: 'CRF', separator: '_', width: 6 },
  PARTY: { prefix: 'PTY', separator: '-', width: 6 },
  MATERIAL: { prefix: 'MAT', separator: '-', width: 6 },
  WAREHOUSE: { prefix: 'WH', separator: '-', width: 6 },
  LOCATION: { prefix: 'LOC', separator: '-', width: 6 },
};

export class BusinessCodeExhaustedError extends Error {
  constructor(kind: BusinessCodeKind) {
    super(`${kind} 自动编码序列已超出可用范围`);
    this.name = 'BusinessCodeExhaustedError';
  }
}

type BusinessCodeClient = Pick<Prisma.TransactionClient, 'businessCodeSequence' | '$executeRaw'>;

export async function nextBusinessCode(kind: BusinessCodeKind, client: BusinessCodeClient = db): Promise<string> {
  const spec = CODE_SPECS[kind];
  const sequence = await client.businessCodeSequence.upsert({
    where: { key: kind },
    create: { key: kind, value: 1 },
    update: { value: { increment: 1 } },
    select: { value: true },
  });

  const serial = String(sequence.value);
  if (serial.length > spec.width) throw new BusinessCodeExhaustedError(kind);

  return `${spec.prefix}${spec.separator}${serial.padStart(spec.width, '0')}`;
}

export async function resolveBusinessCode(
  kind: BusinessCodeKind,
  requestedCode: string | null | undefined,
  client: BusinessCodeClient = db,
): Promise<string> {
  const customCode = requestedCode?.trim();
  if (!customCode) return nextBusinessCode(kind, client);

  await reserveCustomBusinessCode(kind, customCode, client);
  return customCode;
}

/**
 * 手动填写（新建或编辑）的编码若符合自动编码格式，把计数推进到该序号，
 * 以后自动生成的编码不会再回到已占用的值。跳号可以接受，重复不可以。
 * 编辑时应传入同一事务，保存失败时一并回滚。
 */
export async function reserveCustomBusinessCode(
  kind: BusinessCodeKind,
  code: string | null | undefined,
  client: BusinessCodeClient = db,
): Promise<void> {
  const customCode = code?.trim();
  if (!customCode) return;
  const serial = generatedCodeSerial(kind, customCode);
  if (serial === null) return;
  await client.$executeRaw`
    INSERT INTO "BusinessCodeSequence" ("key", "value", "updatedAt")
    VALUES (${kind}, ${serial}, NOW())
    ON CONFLICT ("key") DO UPDATE
       SET "value" = GREATEST("BusinessCodeSequence"."value", EXCLUDED."value"),
           "updatedAt" = NOW()
  `;
}

function generatedCodeSerial(
  kind: BusinessCodeKind,
  code: string,
): number | null {
  const spec = CODE_SPECS[kind];
  const pattern = new RegExp(
    `^${spec.prefix}${spec.separator}(\\d{${spec.width}})$`,
    'i',
  );
  const match = pattern.exec(code);
  if (!match) return null;
  const serial = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(serial) ? serial : null;
}
