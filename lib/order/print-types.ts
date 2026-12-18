import type { OrderStatus } from '../../generated/prisma/enums';

// Narrow view-model the order print renderer actually needs. We flatten the
// DB joins into plain fields so:
//   1. The server page can resolve craft IDs → names once (instead of
//      carrying the whole Craft dictionary into a client bundle).
//   2. Tests can build fixtures without touching Prisma types.
//   3. The same shape can be serialized for Puppeteer's page.evaluate
//      hand-off later if we ever render server-side.

export type PrintDesign = {
  id: string;
  fileType: 'IMAGE' | 'CDR';
  fileUrl: string;
};

// A current-version operation can span multiple items or a packaging group.
// Keep it at order level so progress is never duplicated across item rows.
export type PrintProductionStep = {
  id: string;
  source: 'OPERATION' | 'PROGRESS';
  itemSequence?: number | null;
  itemName?: string | null;
  // Distinguishes operations spanning packaging groups or multiple items.
  scopeLabel?: string | null;
  quantityUnit?: '个' | '袋' | '盒';
  craftName: string;
  plannedQty: number;
  completedQty: number;
  defectQty: number;
  completedAt?: Date | null;
};

export type PrintFoilTechnique =
  | 'UNSPECIFIED'
  | 'NONE'
  | 'FLAT'
  | 'RELIEF'
  | 'RAISED';

export type PrintLamination =
  | 'NONE'
  | 'MATTE'
  | 'SOFT_TOUCH'
  | 'NEW_GLOSS'
  | 'LASER';

export type PrintShipment = {
  id: string;
  sequence: number;
  receiverName?: string | null;
  receiverPhone?: string | null;
  receiverAddress?: string | null;
  expressCode?: string | null;
  carrierCode?: string | null;
  /** 选择“其他”时登记的物流公司名称。 */
  carrierName?: string | null;
  /** 管理员登记过该地址的物流资料；未登记时 carrierCode 只是默认值。 */
  carrierRegistered?: boolean;
  trackingNo?: string | null;
  lines: Array<{
    orderItemSequence: number;
    orderItemFig?: number | null;
    orderItemName: string;
    quantity: number;
  }>;
};

export type PrintOrderItem = {
  id: string;
  // sequence 只用于排序；纸面图号与详情一致，用已保存的图号，历史空值才用序号。
  sequence: number;
  fig?: number | null;
  name: string;
  pricingRoute:
    | 'STOCK_BLANK'
    | 'CUSTOM_SINGLE_FLAT_FOIL'
    | 'COLOR_PRINT'
    | 'MANUAL_QUOTE';
  artworkVersion?: string | null;
  specification?: string | null;
  // 实际生产宽高（毫米，十进制文本）；改尺寸后留空表示交工厂核定。
  customSizeRequested: boolean;
  actualWidthMm: string | null;
  actualHeightMm: string | null;
  paperType?: string | null;
  paperWeightGsm?: number | null;
  quantity: number;
  frontFoilColors: string[];
  backFoilColors: string[];
  foilColors: string[];
  foilTechnique: PrintFoilTechnique;
  hasLocalFoil: boolean | null;
  lamination: PrintLamination;
  printColors: string[];
  printColorsKnown: boolean;
  isDoubleSided: boolean;
  isDoubleColor: boolean;
  craftNames: string[];
  remark?: string | null;
  designs: PrintDesign[];
};

export type PrintPackagingGroup = {
  id: string;
  sequence: number;
  name?: string | null;
  mode: import('@/generated/prisma/enums').OrderPackagingMode;
  actualBagCount: number;
  lines: Array<{
    orderItemId: string;
    orderItemSequence: number;
    unitsPerBag: number;
  }>;
};

export type PrintOrder = {
  simpleProduction?: boolean;
  id: string;
  orderNo: string;
  workOrderVersion: number;
  status: OrderStatus;
  hasPendingChange: boolean;
  customName?: string | null;
  kind: 'NORMAL' | 'REWORK';
  sourceOrderNo?: string | null;
  isUrgent: boolean;
  isSfCollect: boolean;
  promisedDate?: Date | null;
  // 打印单抬头：工单归属的外部销售（DECISIONS 2026-09-24 起收费工单一律归属外部销售；
  // 免费重做取原单的外部销售）。原“客户名称/简称”自 2026-09-13 起不再录入，不再打印。
  externalSalesName?: string | null;
  receiverName?: string | null;
  receiverPhone?: string | null;
  receiverAddress?: string | null;
  expressCode?: string | null;
  packageRequirement?: string | null;
  remark?: string | null;
  submittedAt?: Date | null;
  createdAt: Date;
  items: PrintOrderItem[];
  // Only non-cancelled rows belonging to this exact workOrderVersion.
  productionSteps: PrintProductionStep[];
  packagingGroups: PrintPackagingGroup[];
  shipments: PrintShipment[];
  // Pre-rendered so the browser print view and renderToStaticMarkup PDF
  // consume the exact same QR SVG without a client-only QR dependency.
  orderQrSvg: string;
};
