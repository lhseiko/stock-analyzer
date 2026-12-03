/**
 * Document Store Module
 * 本地文档存储系统 — 按公司存储年报、季报、公告等文件
 * 
 * 目录结构: data/companies/{stockCode}/{type}/{filename}
 * 元数据索引: data/index.json
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const COMPANIES_DIR = path.join(DATA_DIR, 'companies');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');

// 文档类型定义
// 20260821f：新增 semi（半年报）类型——「中期报告/半年度报告」与「年度报告」「季度报告」区分开，
// 保证判断引擎识别的财报事件（如"2026年中报发布"）与资料库分类口径一致。
const DOC_TYPES = {
  annual: { key: 'annual', label: '年报', icon: '📋' },
  semi: { key: 'semi', label: '半年报', icon: '📅' },
  quarterly: { key: 'quarterly', label: '季报', icon: '📅' },
  announcement: { key: 'announcement', label: '公告', icon: '📢' },
  research: { key: 'research', label: '研报', icon: '📊' },
  other: { key: 'other', label: '其他', icon: '📄' },
};

// 确保目录存在
function ensureDirs() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(COMPANIES_DIR)) fs.mkdirSync(COMPANIES_DIR, { recursive: true });
  if (!fs.existsSync(INDEX_FILE)) {
    fs.writeFileSync(INDEX_FILE, JSON.stringify({ documents: {}, companies: {} }, null, 2), 'utf8');
  }
}

// 读取索引
function readIndex() {
  ensureDirs();
  try {
    return JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  } catch (e) {
    return { documents: {}, companies: {} };
  }
}

// 写入索引
function writeIndex(index) {
  ensureDirs();
  fs.writeFileSync(INDEX_FILE, JSON.stringify(index, null, 2), 'utf8');
}

// 生成文档ID
function generateDocId() {
  return 'doc_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6);
}

/**
 * 添加文档
 * @param {Object} params - { stockCode, stockName, type, fileName, filePath, fileSize, year, quarter, title, description }
 * @returns {Object} 文档元数据
 */
function addDocument(params) {
  const index = readIndex();
  const docId = generateDocId();
  
  const doc = {
    id: docId,
    stockCode: params.stockCode,
    stockName: params.stockName || '',
    type: params.type || 'other',
    typeName: DOC_TYPES[params.type]?.label || '其他',
    fileName: params.fileName,
    fileSize: params.fileSize || 0,
    fileType: path.extname(params.fileName).toLowerCase(),
    year: params.year || '',
    quarter: params.quarter || '',
    title: params.title || params.fileName,
    description: params.description || '',
    uploadedAt: new Date().toISOString(),
    relativePath: params.relativePath || '',
    md5: params.md5 || '',
  };

  // 存入索引
  index.documents[docId] = doc;

  // 更新公司索引
  if (!index.companies[params.stockCode]) {
    index.companies[params.stockCode] = {
      stockCode: params.stockCode,
      stockName: params.stockName || '',
      docCount: 0,
      types: {},
      lastUpdated: new Date().toISOString(),
    };
  }
  const company = index.companies[params.stockCode];
  company.stockName = params.stockName || company.stockName;
  company.docCount = (company.docCount || 0) + 1;
  if (!company.types[doc.type]) company.types[doc.type] = 0;
  company.types[doc.type]++;
  company.lastUpdated = new Date().toISOString();

  writeIndex(index);
  return doc;
}

/**
 * 获取公司的所有文档
 */
function listCompanyDocuments(stockCode) {
  const index = readIndex();
  const docs = Object.values(index.documents)
    .filter(d => d.stockCode === stockCode)
    .sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
  return docs;
}

/**
 * 获取公司统计信息
 */
function getCompanyInfo(stockCode) {
  const index = readIndex();
  const company = index.companies[stockCode];
  if (!company) return null;
  const docs = listCompanyDocuments(stockCode);
  return {
    ...company,
    documents: docs,
    typeBreakdown: Object.entries(company.types || {}).map(([type, count]) => ({
      type,
      typeName: DOC_TYPES[type]?.label || type,
      icon: DOC_TYPES[type]?.icon || '📄',
      count,
    })),
  };
}

/**
 * 列出所有有文档的公司
 */
function listAllCompanies() {
  const index = readIndex();
  return Object.values(index.companies || {})
    .sort((a, b) => new Date(b.lastUpdated) - new Date(a.lastUpdated));
}

// ── [第07条 S1-1] 冷归档支持 ──
// ≤2023 年报、2024 上半年补差与存量 companies PDF 迁到**项目同级外置目录**
// stock-analyzer-archive/ 后，原路径文件消失。这里统一给出「文件是否还在 / 归档副本在哪 /
// 给模型的降级文案」，供 earnings、reportSync、deep/research 三处调用方复用。
// 注意：hint 里的 archive/reports/<年>/ 是面向模型的逻辑位置说明，保持原文案；
// 物理存在性检查必须使用下面的外置绝对路径，否则会误报「原文缺失」。
const ARCHIVE_DIR = path.join(__dirname, '..', '..', 'stock-analyzer-archive');

function _docFullPath(doc) {
  return doc.relativePath
    ? path.join(DATA_DIR, doc.relativePath)
    : path.join(COMPANIES_DIR, doc.stockCode, doc.type, doc.fileName);
}

function _docYearOf(doc) {
  if (doc && doc.year) return String(doc.year);
  const m = String((doc && (doc.title || doc.fileName)) || '').match(/(20\d{2})年/);
  return m ? m[1] : '';
}

/** 该文档的冷归档目标路径（不存在时也返回，便于「归档副本是否在」的判定） */
function archivedPathOf(doc) {
  if (!doc) return null;
  const base = doc.fileName || path.basename(doc.relativePath || '');
  if (!base) return null;
  if (doc.relativePath) {
    const y = _docYearOf(doc);
    if (!y) return null;
    return path.join(ARCHIVE_DIR, 'reports', y, doc.stockCode || '', base);
  }
  return path.join(ARCHIVE_DIR, 'companies', doc.stockCode || '', doc.type || '', base);
}

/**
 * 文档状态：exists / missing / archived / archivedPath / hint。
 * hint 是给 prompt 的降级文案（S1-1 要求「不只 console.warn」）。
 */
function documentStatus(doc) {
  const fullPath = _docFullPath(doc);
  let exists = false;
  try { exists = fs.existsSync(fullPath); } catch (e) { exists = false; }
  if (exists) return { fullPath, exists: true, missing: false, archived: false, archivedPath: null, hint: null };
  const ap = archivedPathOf(doc);
  let archived = false;
  try { archived = !!(ap && fs.existsSync(ap)); } catch (e) { archived = false; }
  const isReport = !!doc.relativePath;
  let hint;
  if (archived) {
    hint = isReport
      ? `原文已归档至 archive/reports/${_docYearOf(doc)}/，本节正文不可用`
      : '原文已归档至 archive/companies/，本节正文不可用';
  } else {
    hint = '原文缺失（未找到归档副本），本节正文不可用';
  }
  return { fullPath, exists: false, missing: true, archived, archivedPath: ap, hint };
}

/**
 * 获取文档完整路径
 * 若文档记录带有 relativePath（外部存储，如 data/reports 下），优先按相对路径解析。
 * [第07条 S1-1] 增量返回 missing/archivedHint/archived/archivedPath；doc/fullPath 语义不变。
 */
function getDocumentPath(docId) {
  const index = readIndex();
  const doc = index.documents[docId];
  if (!doc) return null;
  const st = documentStatus(doc);
  return {
    doc,
    fullPath: st.fullPath,
    missing: st.missing,
    archivedHint: st.hint,
    archived: st.archived,
    archivedPath: st.archivedPath,
  };
}

/**
 * 按 relativePath 查找文档（用于避免重复登记已下载的文件）
 */
function findByRelativePath(relPath) {
  const index = readIndex();
  return Object.values(index.documents).find(d => d.relativePath === relPath) || null;
}

/**
 * 删除文档
 */
function deleteDocument(docId) {
  const index = readIndex();
  const doc = index.documents[docId];
  if (!doc) return { success: false, error: '文档不存在' };

  // 删除文件（外部存储文件同样删，但 data/reports 下的年报通常希望保留，这里仍按记录删除）
  const filePath = doc.relativePath
    ? path.join(DATA_DIR, doc.relativePath)
    : path.join(COMPANIES_DIR, doc.stockCode, doc.type, doc.fileName);
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (e) {
    console.error('Delete file error:', e.message);
  }

  // 更新索引
  delete index.documents[docId];
  const company = index.companies[doc.stockCode];
  if (company) {
    company.docCount = Math.max(0, (company.docCount || 0) - 1);
    if (company.types[doc.type]) {
      company.types[doc.type] = Math.max(0, company.types[doc.type] - 1);
      if (company.types[doc.type] === 0) delete company.types[doc.type];
    }
    company.lastUpdated = new Date().toISOString();
    if (company.docCount === 0) {
      delete index.companies[doc.stockCode];
    }
  }

  writeIndex(index);
  return { success: true };
}

/**
 * 更新文档元数据（不删除记录、不改变 docId）
 * [20261117a] 供 reportSync 使用：当同一报告期已有记录、但原指向的文件已丢失（孤儿）时，
 * 把该记录原地改指向新落盘的文件，避免「同一报告期登记出第二条记录」。
 * 若 type 发生变化，同步调整 companies 计数口径。
 * @param {string} docId
 * @param {Object} patch 允许字段：fileName/fileSize/relativePath/title/type/year/quarter/description/stockName
 */
function updateDocument(docId, patch = {}) {
  const index = readIndex();
  const doc = index.documents[docId];
  if (!doc) return { success: false, error: '文档不存在' };

  const allowed = ['fileName', 'fileSize', 'relativePath', 'title', 'type', 'year', 'quarter', 'description', 'stockName', 'md5'];
  const oldType = doc.type;
  for (const k of allowed) {
    if (patch[k] !== undefined) doc[k] = patch[k];
  }
  if (patch.type !== undefined) doc.typeName = DOC_TYPES[patch.type]?.label || '其他';

  // type 改变时同步公司分类计数（同 deleteDocument/addDocument 的计数口径）
  if (patch.type !== undefined && oldType !== doc.type) {
    const company = index.companies && index.companies[doc.stockCode];
    if (company && company.types) {
      if (company.types[oldType]) {
        company.types[oldType] = Math.max(0, company.types[oldType] - 1);
        if (company.types[oldType] === 0) delete company.types[oldType];
      }
      company.types[doc.type] = (company.types[doc.type] || 0) + 1;
    }
    if (company) company.lastUpdated = new Date().toISOString();
  }

  doc.updatedAt = new Date().toISOString();
  writeIndex(index);
  return { success: true, doc };
}

/**
 * 搜索文档
 */
function searchDocuments(query) {
  const index = readIndex();
  const q = query.toLowerCase().trim();
  if (!q) return [];
  
  return Object.values(index.documents).filter(d => {
    return (d.title || '').toLowerCase().includes(q) ||
           (d.fileName || '').toLowerCase().includes(q) ||
           (d.stockName || '').toLowerCase().includes(q) ||
           (d.stockCode || '').toLowerCase().includes(q) ||
           (d.description || '').toLowerCase().includes(q) ||
           (d.year || '').includes(q);
  }).sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
}

/**
 * 获取存储路径
 */
function getStoragePath(stockCode, type) {
  const dir = path.join(COMPANIES_DIR, stockCode, type);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 获取存储统计
 */
function getStorageStats() {
  const index = readIndex();
  const docs = Object.values(index.documents);
  const totalSize = docs.reduce((sum, d) => sum + (d.fileSize || 0), 0);
  
  const typeStats = {};
  for (const [key, val] of Object.entries(DOC_TYPES)) {
    typeStats[key] = {
      label: val.label,
      icon: val.icon,
      count: docs.filter(d => d.type === key).length,
    };
  }
  
  return {
    totalDocuments: docs.length,
    totalCompanies: Object.keys(index.companies || {}).length,
    totalSize,
    totalSizeMB: Math.round(totalSize / 1024 / 1024 * 100) / 100,
    typeStats,
  };
}

module.exports = {
  DOC_TYPES,
  ensureDirs,
  addDocument,
  listCompanyDocuments,
  getCompanyInfo,
  listAllCompanies,
  getDocumentPath,
  documentStatus,      // [第07条 S1-1] 供 reportSync / deep/research 复用
  archivedPathOf,      // [第07条 S1-1] 冷归档目标路径
  findByRelativePath,
  deleteDocument,
  updateDocument,
  searchDocuments,
  getStoragePath,
  getStorageStats,
};
