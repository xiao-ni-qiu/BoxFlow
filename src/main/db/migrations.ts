export interface Migration {
  version: number
  name: string
  sql: string
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial-schema',
    sql: `
CREATE TABLE IF NOT EXISTS suppliers (
  id TEXT PRIMARY KEY,
  code TEXT,
  name TEXT NOT NULL,
  short_name TEXT,
  contact_name TEXT,
  phone TEXT,
  email TEXT,
  address TEXT,
  website TEXT,
  payment_terms TEXT,
  level INTEGER NOT NULL DEFAULT 3,
  tags TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_suppliers_name ON suppliers (name);
CREATE INDEX IF NOT EXISTS ix_suppliers_status ON suppliers (status);

CREATE TABLE IF NOT EXISTS storage_locations (
  id TEXT PRIMARY KEY,
  parent_id TEXT REFERENCES storage_locations (id) ON DELETE SET NULL,
  code TEXT NOT NULL,
  full_code TEXT NOT NULL,
  name TEXT,
  kind TEXT NOT NULL DEFAULT 'box',
  capacity INTEGER,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_locations_full_code ON storage_locations (full_code);

CREATE TABLE IF NOT EXISTS components (
  id TEXT PRIMARY KEY,
  part_number TEXT NOT NULL,
  manufacturer TEXT NOT NULL DEFAULT '',
  category TEXT,
  package TEXT,
  description TEXT,
  date_code TEXT,
  packaging TEXT,
  quantity INTEGER NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT '个',
  safety_stock INTEGER NOT NULL DEFAULT 0,
  unit_price REAL,
  currency TEXT NOT NULL DEFAULT 'CNY',
  moq INTEGER,
  msl INTEGER,
  rohs INTEGER,
  location_id TEXT REFERENCES storage_locations (id) ON DELETE SET NULL,
  location_full_code TEXT,
  supplier_id TEXT REFERENCES suppliers (id) ON DELETE SET NULL,
  image_path TEXT,
  tags TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_components_part ON components (part_number, manufacturer);
CREATE INDEX IF NOT EXISTS ix_components_manufacturer ON components (manufacturer);
CREATE INDEX IF NOT EXISTS ix_components_category ON components (category);
CREATE INDEX IF NOT EXISTS ix_components_location ON components (location_full_code);
CREATE INDEX IF NOT EXISTS ix_components_supplier ON components (supplier_id);
CREATE INDEX IF NOT EXISTS ix_components_status ON components (status);
CREATE INDEX IF NOT EXISTS ix_components_updated ON components (updated_at DESC);

CREATE TABLE IF NOT EXISTS stock_movements (
  id TEXT PRIMARY KEY,
  component_id TEXT NOT NULL REFERENCES components (id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  before_qty INTEGER NOT NULL,
  after_qty INTEGER NOT NULL,
  unit_price REAL,
  supplier_id TEXT REFERENCES suppliers (id) ON DELETE SET NULL,
  date_code TEXT,
  project_ref TEXT,
  operator TEXT NOT NULL DEFAULT 'local',
  note TEXT,
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_mov_component ON stock_movements (component_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS ix_mov_occurred ON stock_movements (occurred_at DESC);
CREATE INDEX IF NOT EXISTS ix_mov_type ON stock_movements (type, occurred_at);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  component_id TEXT NOT NULL REFERENCES components (id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'other',
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  mime TEXT,
  size INTEGER,
  sha256 TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_att_component ON attachments (component_id);
`
  },
  {
    version: 2,
    name: 'component-kind',
    // 同一张表承载元器件 / 开发板 / 电子模块 / 五金 / 耗材，靠 kind 区分
    sql: `
ALTER TABLE components ADD COLUMN kind TEXT NOT NULL DEFAULT 'component';
CREATE INDEX IF NOT EXISTS ix_components_kind ON components (kind, status);
`
  },
  {
    version: 3,
    name: 'ai-assistant',
    // 助手会话与消息，关掉软件再打开还能接着聊
    sql: `
CREATE TABLE IF NOT EXISTS ai_conversations (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES ai_conversations (id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  tools TEXT,
  attachments TEXT,
  error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_ai_msg_conv ON ai_messages (conversation_id, created_at);
`
  },
  {
    version: 4,
    name: 'component-image-url',
    // 照片只存外链：数据全在本地的前提下，不把二进制塞进 SQLite。
    // 与早期预留的 image_path（本地附件路径）分开，互不干扰。
    sql: `ALTER TABLE components ADD COLUMN image_url TEXT;`
  },
  {
    version: 5,
    name: 'component-unique-with-package',
    // 唯一性从 (part_number, manufacturer) 放宽为 (part_number, manufacturer, package)：
    // 同一厂家同一型号但封装不同（如 0402 / 0603）的物料允许并存。
    sql: `
DROP INDEX IF EXISTS ux_components_part;
CREATE UNIQUE INDEX IF NOT EXISTS ux_components_part ON components (part_number, manufacturer, ifnull(package, ''));
`
  },
  {
    version: 6,
    name: 'component-sources',
    // 商城资料缓存：一条物料在一个数据源下最多一条记录。
    // 只存外链与检索快照，图片 / PDF 二进制不进库（需要离线留档时下载成附件）。
    sql: `
CREATE TABLE IF NOT EXISTS component_sources (
  id TEXT PRIMARY KEY,
  component_id TEXT NOT NULL REFERENCES components (id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'lcsc',
  product_code TEXT NOT NULL,
  model TEXT,
  brand TEXT,
  spec TEXT,
  product_url TEXT NOT NULL,
  image_url TEXT,
  datasheet_url TEXT,
  datasheet_pdf_url TEXT,
  stock INTEGER,
  price REAL,
  moq INTEGER,
  currency TEXT NOT NULL DEFAULT 'CNY',
  match_score INTEGER NOT NULL DEFAULT 0,
  matched_by TEXT NOT NULL DEFAULT 'auto',
  candidates TEXT,
  fetched_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_component_sources ON component_sources (component_id, source);
`
  },
  {
    version: 7,
    name: 'drop-overseas-source-cache',
    // 1.3.x 的商城资料取自 LCSC 国际站：美元价、海外仓库存、lcsc.com 链接。
    // 换到国内站后这些缓存不能再用（价格口径会误导采购），直接清掉，
    // 下次打开详情按国内站重新检索，用户手动指定的关联也会一并重来。
    sql: `DELETE FROM component_sources;`
  },
  {
    version: 8,
    name: 'component-tolerance',
    // 误差范围（容差）：电阻 ±1%、电容 ±10%、晶振 ±20ppm 这类参数，
    // 是选型替代时最先要对的指标，单独存一列方便展示与后续筛选。
    sql: `ALTER TABLE components ADD COLUMN tolerance TEXT;`
  }
]
