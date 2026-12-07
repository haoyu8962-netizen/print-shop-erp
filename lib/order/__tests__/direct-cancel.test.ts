import { describe, expect, it } from 'vitest';
import { OrderKind, OrderSettlementType, OrderStatus, Role, ShipmentStatus } from '../../../generated/prisma/enums';
import { canShowAdminDirectCancel, canShowAdminReworkCancel, isDirectCancelStatus, isReworkCancelStatus, REWORK_CANCEL_STATUSES } from '../direct-cancel';
import { canTransitionOrder } from '../status-machine';

describe('isDirectCancelStatus', () => {
  it.each([
    OrderStatus.DRAFT,
    OrderStatus.SUBMITTED,
    OrderStatus.PENDING_FACTORY,
    OrderStatus.REJECTED,
  ])('%s 尚未进入已确认生产合同，可直接撤回', (status) => {
    expect(isDirectCancelStatus(status)).toBe(true);
  });

  it.each([
    OrderStatus.CONFIRMED,
    OrderStatus.ON_HOLD,
    OrderStatus.RELEASED,
    OrderStatus.FOILING,
    OrderStatus.PACKING,
    OrderStatus.SHIPPED,
    OrderStatus.SETTLED,
    OrderStatus.CANCELLED,
  ])('%s 必须走取消申请或已是终态，不能直接取消', (status) => {
    expect(isDirectCancelStatus(status)).toBe(false);
  });
});

describe('canShowAdminDirectCancel（工单详情页入口）', () => {
  it('管理员对停在 SUBMITTED 的内部/直营单可见取消入口', () => {
    expect(canShowAdminDirectCancel(Role.ADMIN, OrderStatus.SUBMITTED)).toBe(true);
  });

  it('任一地址已发货时不显示直接取消入口（正常收费）', () => {
    expect(canShowAdminDirectCancel(Role.ADMIN, OrderStatus.SUBMITTED, [{ status: ShipmentStatus.SHIPPED }])).toBe(false);
    expect(canShowAdminDirectCancel(Role.ADMIN, OrderStatus.SUBMITTED, [{ status: ShipmentStatus.PLANNED }])).toBe(true);
  });

  it('管理员对已确认工单不显示直接取消入口', () => {
    expect(canShowAdminDirectCancel(Role.ADMIN, OrderStatus.CONFIRMED)).toBe(false);
  });

  it.each([Role.SALES, Role.WORKER])(
    '%s 在管理后台详情页不显示直接取消入口',
    (role) => {
      expect(canShowAdminDirectCancel(role, OrderStatus.SUBMITTED)).toBe(false);
    },
  );
});

// 业主 2026-12-04 规则 3：免费重做单发货前管理员可直接取消。
describe('canShowAdminReworkCancel', () => {
  const rework = { kind: OrderKind.REWORK, settlementType: OrderSettlementType.NO_CHARGE, status: OrderStatus.RELEASED, shipments: [] as { status: ShipmentStatus }[] };
  it.each([OrderStatus.CONFIRMED, OrderStatus.ON_HOLD, OrderStatus.RELEASED, OrderStatus.FOILING, OrderStatus.PACKING,
    OrderStatus.SCHEDULING, OrderStatus.IN_PRODUCTION, OrderStatus.COMPLETED])('%s 的免费重做单可直接取消', status => {
    expect(isReworkCancelStatus(status)).toBe(true);
    expect(canShowAdminReworkCancel(Role.ADMIN, { ...rework, status })).toBe(true);
  });
  it.each([OrderStatus.SHIPPED, OrderStatus.SETTLED, OrderStatus.CANCELLED, OrderStatus.DRAFT])('%s 不显示', status => {
    expect(canShowAdminReworkCancel(Role.ADMIN, { ...rework, status })).toBe(false);
  });
  it('已有地址发货、非管理员、普通单或收费单都不显示', () => {
    expect(canShowAdminReworkCancel(Role.ADMIN, { ...rework, shipments: [{ status: ShipmentStatus.SHIPPED }] })).toBe(false);
    expect(canShowAdminReworkCancel(Role.SALES, rework)).toBe(false);
    expect(canShowAdminReworkCancel(Role.ADMIN, { ...rework, kind: OrderKind.NORMAL })).toBe(false);
    expect(canShowAdminReworkCancel(Role.ADMIN, { ...rework, settlementType: OrderSettlementType.EXTERNAL_SALES })).toBe(false);
    expect(canShowAdminReworkCancel(Role.ADMIN, { ...rework, settlementType: null })).toBe(false);
    expect(canShowAdminReworkCancel(Role.ADMIN, { ...rework, shipments: [{ status: ShipmentStatus.PLANNED }] })).toBe(true);
  });
  it('每个可取消状态都允许转入已取消', () => {
    for (const status of REWORK_CANCEL_STATUSES) expect(canTransitionOrder(status, OrderStatus.CANCELLED)).toBe(true);
  });
});
