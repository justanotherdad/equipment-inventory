import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import multer from 'multer';
import archiver from 'archiver';
import { createClient } from '@supabase/supabase-js';
import { SquareClient, SquareEnvironment } from 'square';
import { Database } from './database';
import { authMiddleware } from './auth';

function errorMessage(err: unknown, fallback = 'Unknown error'): string {
  if (err instanceof Error && err.message.trim()) return err.message;
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    const message = (err as { message: string }).message.trim();
    if (message) return message;
  }
  return fallback;
}

const app = express();
const PORT = parseInt(process.env.PORT ?? '', 10) || 3000;

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_KEY;
const storageBucket = process.env.SUPABASE_STORAGE_BUCKET || 'calibration-records';
const imagesBucket = process.env.SUPABASE_IMAGES_BUCKET || 'equipment-images';

if (!supabaseUrl || !supabaseServiceKey) {
  console.error('Missing SUPABASE_URL or SUPABASE_SERVICE_KEY. Set these environment variables.');
  process.exit(1);
}

const supabase = createClient(supabaseUrl, supabaseServiceKey);
const db = new Database(supabaseUrl, supabaseServiceKey);

const squareAccessToken = process.env.SQUARE_ACCESS_TOKEN;
const squareLocationId = process.env.SQUARE_LOCATION_ID;
const squareClient = squareAccessToken && squareLocationId
  ? new SquareClient({
      token: squareAccessToken,
      environment: process.env.SQUARE_ENV === 'production' ? SquareEnvironment.Production : SquareEnvironment.Sandbox,
    })
  : null;

/** Apex hostname (no www). Set CANONICAL_HOST in env if your live domain differs from default. */
const CANONICAL_HOST = (process.env.CANONICAL_HOST || 'equipforge.com').toLowerCase().replace(/^www\./, '');

// Behind LiteSpeed/nginx: trust X-Forwarded-* for HTTPS detection
app.set('trust proxy', 1);

// www → apex (301). Runs before SSL is irrelevant in the browser once TLS terminates; same host must reach Node.
app.use((req, res, next) => {
  const host = req.get('host')?.split(':')[0]?.toLowerCase();
  if (host === `www.${CANONICAL_HOST}`) {
    const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
    const safeProto = proto === 'http' || proto === 'https' ? proto : 'https';
    const url = `${safeProto}://${CANONICAL_HOST}${req.originalUrl}`;
    return res.redirect(301, url);
  }
  next();
});

// Multer for PDF uploads (memory storage - we'll upload to Supabase)
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') cb(null, true);
    else cb(new Error('Only PDF files are allowed'));
  },
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
});

// Multer for equipment image uploads
const uploadImage = multer({
  storage: multer.memoryStorage(),
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/')) cb(null, true);
    else cb(new Error('Only image files are allowed'));
  },
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
});

app.use(cors());
app.use(express.json());

/** No auth — for hosting load balancers / probes. */
app.get('/health', (_req, res) => {
  res.status(200).type('text').send('ok');
});

// Auth: get or create profile (requires valid JWT)
app.get('/api/auth/me', authMiddleware, async (req, res) => {
  try {
    res.json(req.profile);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

// All API routes require auth
app.use('/api', authMiddleware);

/** Super Admin optional company scope from ?company_id=. null = all companies. */
function parseCompanyScope(req: express.Request): number | null | undefined {
  if (req.profile?.role !== 'super_admin') return undefined;
  const raw = req.query.company_id;
  if (raw == null || raw === '' || raw === 'all') return null;
  const n = parseInt(String(raw), 10);
  return Number.isNaN(n) ? null : n;
}

// API routes
app.get('/api/equipment-types', async (req, res) => {
  try {
    const data = await db.getEquipmentTypes(req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/equipment-types', async (req, res) => {
  try {
    const profile = req.profile;
    if (!profile) return res.status(401).json({ error: 'Unauthorized' });
    let companyId: number | null | undefined = parseCompanyScope(req);
    if (profile.role === 'super_admin') {
      if (companyId == null && req.body?.company_id != null) {
        companyId = parseInt(String(req.body.company_id), 10);
      }
      if (companyId == null || Number.isNaN(companyId)) {
        return res.status(400).json({ error: 'Select a company before adding an equipment type' });
      }
    } else if (profile.role === 'company_admin' || profile.role === 'equipment_manager' || profile.role === 'user') {
      companyId = profile.company_id ?? (await db.getDefaultCompanyId());
      if (companyId == null) return res.status(400).json({ error: 'No company assigned' });
    } else {
      return res.status(403).json({ error: 'Access denied' });
    }
    await db.createEquipmentType({
      name: req.body.name,
      requires_calibration: !!req.body.requires_calibration,
      calibration_frequency_months: req.body.calibration_frequency_months,
      company_id: companyId,
    });
    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.put('/api/equipment-types/:id', async (req, res) => {
  try {
    await db.updateEquipmentType(parseInt(req.params.id, 10), req.body, req.profile, parseCompanyScope(req));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.delete('/api/equipment-types/:id', async (req, res) => {
  try {
    await db.deleteEquipmentType(parseInt(req.params.id, 10), req.profile, parseCompanyScope(req));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/equipment', async (req, res) => {
  try {
    const data = await db.getAllEquipment(req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/equipment/calibration-status', async (req, res) => {
  try {
    const data = await db.getCalibrationStatus(req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/equipment/barcode/:barcode', async (req, res) => {
  try {
    const eq = await db.getEquipmentByBarcode(req.params.barcode, req.profile);
    res.json(eq ?? null);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/equipment/:id', async (req, res) => {
  try {
    const eq = await db.getEquipmentById(parseInt(req.params.id, 10), req.profile);
    res.json(eq ?? null);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/equipment', async (req, res) => {
  try {
    if (req.profile?.role === 'company_admin' && req.profile.company_id) {
      const deptId = req.body.department_id;
      if (deptId != null) {
        const ok = await db.isDepartmentInCompany(parseInt(String(deptId), 10), req.profile.company_id);
        if (!ok) return res.status(403).json({ error: 'Department must belong to your company' });
      } else {
        return res.status(400).json({ error: 'Department is required' });
      }
    }
    const id = await db.createEquipment(req.body);
    res.status(201).json({ id });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.put('/api/equipment/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (req.profile?.role === 'company_admin') {
      const existing = await db.getEquipmentById(id, req.profile);
      if (!existing) return res.status(403).json({ error: 'Access denied' });
    }
    await db.updateEquipment(id, req.body);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.put('/api/equipment/bulk', async (req, res) => {
  try {
    const { ids, ...data } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: 'ids array required' });
    const idList = ids.map((x: unknown) => parseInt(String(x), 10));
    if (req.profile?.role === 'company_admin') {
      for (const id of idList) {
        const existing = await db.getEquipmentById(id, req.profile);
        if (!existing) return res.status(403).json({ error: 'Access denied to one or more equipment items' });
      }
    }
    await db.bulkUpdateEquipment(idList, data);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.delete('/api/equipment/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (req.profile?.role === 'company_admin') {
      const existing = await db.getEquipmentById(id, req.profile);
      if (!existing) return res.status(403).json({ error: 'Access denied' });
    }
    const records = await db.getCalibrationRecords(id);
    for (const r of records) {
      await supabase.storage.from(storageBucket).remove([r.storage_path]);
    }
    await db.deleteEquipment(id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

// Equipment image routes
app.post('/api/equipment/:id/image', uploadImage.single('image'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No image file uploaded' });
    const equipmentId = parseInt(req.params.id, 10);
    const eq = await db.getEquipmentById(equipmentId, req.profile);
    if (!eq) return res.status(404).json({ error: 'Equipment not found' });

    // Delete old image if exists
    if (eq.image_path) {
      await supabase.storage.from(imagesBucket).remove([eq.image_path]);
    }

    const ext = path.extname(req.file.originalname) || '.jpg';
    const imagePath = `${equipmentId}/${Date.now()}${ext}`;
    const { error: uploadErr } = await supabase.storage
      .from(imagesBucket)
      .upload(imagePath, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: false,
      });
    if (uploadErr) throw uploadErr;

    await db.updateEquipment(equipmentId, { image_path: imagePath });
    res.status(201).json({ ok: true, image_path: imagePath });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.delete('/api/equipment/:id/image', async (req, res) => {
  try {
    const equipmentId = parseInt(req.params.id, 10);
    const eq = await db.getEquipmentById(equipmentId, req.profile);
    if (!eq) return res.status(404).json({ error: 'Equipment not found' });
    if (eq.image_path) {
      await supabase.storage.from(imagesBucket).remove([eq.image_path]);
    }
    await db.updateEquipment(equipmentId, { image_path: null });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/equipment/:id/image-url', async (req, res) => {
  try {
    const equipmentId = parseInt(req.params.id, 10);
    const eq = await db.getEquipmentById(equipmentId, req.profile);
    if (!eq || !eq.image_path) return res.json({ url: null });
    const { data, error } = await supabase.storage
      .from(imagesBucket)
      .createSignedUrl(eq.image_path, 3600); // 1hr expiry
    if (error || !data?.signedUrl) return res.json({ url: null });
    res.json({ url: data.signedUrl });
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/sign-outs', async (req, res) => {
  try {
    const data = await db.getAllSignOuts(req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/sign-outs/active', async (req, res) => {
  try {
    const data = await db.getActiveSignOuts(req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/sign-outs/equipment/:equipmentId', async (req, res) => {
  try {
    const data = await db.getSignOutsByEquipment(parseInt(req.params.equipmentId, 10));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/sign-outs/active/equipment/:equipmentId', async (req, res) => {
  try {
    const so = await db.getActiveSignOutByEquipmentId(parseInt(req.params.equipmentId, 10));
    res.json(so ?? null);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/sign-outs/date-range', async (req, res) => {
  try {
    const { start, end } = req.query;
    if (typeof start !== 'string' || typeof end !== 'string') {
      return res.status(400).json({ error: 'start and end query params required (YYYY-MM-DD)' });
    }
    const data = await db.getSignOutsInDateRange(req.profile, start, end);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/equipment-tested', async (req, res) => {
  try {
    const data = await db.getEquipmentTested(req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/equipment-tested/:equipmentNumber', async (req, res) => {
  try {
    const equipmentNumber = decodeURIComponent(req.params.equipmentNumber);
    const data = await db.getEquipmentTestedDetail(req.profile, equipmentNumber, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/sign-outs', async (req, res) => {
  try {
    const id = await db.createSignOut(req.body);
    res.status(201).json({ id });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/sites', async (req, res) => {
  try {
    const data = await db.getSitesForProfile(req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/checkouts', async (req, res) => {
  try {
    if (!req.profile) return res.status(401).json({ error: 'Unauthorized' });
    const result = await db.createCheckout(req.profile, req.body);
    res.status(201).json(result);
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.put('/api/sign-outs/:id', async (req, res) => {
  try {
    if (!req.profile) return res.status(401).json({ error: 'Unauthorized' });
    const role = req.profile.role;
    if (role !== 'super_admin' && role !== 'company_admin' && role !== 'equipment_manager') {
      return res.status(403).json({ error: 'Equipment manager access required' });
    }
    const { signed_out_at, date_from, date_to } = req.body as {
      signed_out_at?: string;
      date_from?: string | null;
      date_to?: string | null;
    };
    await db.updateSignOut(parseInt(req.params.id, 10), { signed_out_at, date_from, date_to }, req.profile);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.post('/api/sign-outs/:id/check-in', async (req, res) => {
  try {
    const { signed_in_by, cal_date, due_date, equipment_number_to_test } = req.body as {
      signed_in_by: string;
      cal_date?: string | null;
      due_date?: string | null;
      equipment_number_to_test?: string | null;
    };
    await db.checkInSignOut(parseInt(req.params.id, 10), {
      signed_in_by,
      cal_date: cal_date ?? null,
      due_date: due_date ?? null,
      equipment_number_to_test: equipment_number_to_test ?? null,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/notifications', async (req, res) => {
  try {
    if (!req.profile) return res.status(401).json({ error: 'Unauthorized' });
    const unreadOnly = req.query.unread === '1' || req.query.unread === 'true';
    const data = await db.getNotifications(req.profile.id, unreadOnly, req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/notifications/unread-count', async (req, res) => {
  try {
    if (!req.profile) return res.status(401).json({ error: 'Unauthorized' });
    const count = await db.getUnreadNotificationCount(req.profile.id, req.profile, parseCompanyScope(req));
    res.json({ count });
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/notifications/mark-read', async (req, res) => {
  try {
    if (!req.profile) return res.status(401).json({ error: 'Unauthorized' });
    const { ids, all } = req.body as { ids?: number[]; all?: boolean };
    if (all) await db.markAllNotificationsRead(req.profile.id, req.profile, parseCompanyScope(req));
    else if (Array.isArray(ids)) await db.markNotificationsRead(req.profile.id, ids);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/usage/sign-out/:signOutId', async (req, res) => {
  try {
    const data = await db.getUsageBySignOut(parseInt(req.params.signOutId, 10));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/usage', async (req, res) => {
  try {
    await db.addUsage(req.body);
    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.delete('/api/usage/:id', async (req, res) => {
  try {
    await db.removeUsage(parseInt(req.params.id, 10));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/calibration-records/equipment/:equipmentId', async (req, res) => {
  try {
    const equipmentId = parseInt(req.params.equipmentId, 10);
    if (req.profile?.role === 'company_admin') {
      const eq = await db.getEquipmentById(equipmentId, req.profile);
      if (!eq) return res.status(403).json({ error: 'Access denied' });
    }
    const records = await db.getCalibrationRecords(equipmentId);
    res.json(records.map((r) => ({ ...r, download_url: `/api/calibration-records/${r.id}/download` })));
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/calibration-records/equipment/:equipmentId', upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const equipmentId = parseInt(req.params.equipmentId, 10);
    if (req.profile?.role === 'company_admin') {
      const eq = await db.getEquipmentById(equipmentId, req.profile);
      if (!eq) return res.status(403).json({ error: 'Access denied' });
    }
    const ext = path.extname(req.file.originalname) || '.pdf';
    const storagePath = `${equipmentId}/${Date.now()}${ext}`;

    const { error: uploadErr } = await supabase.storage
      .from(storageBucket)
      .upload(storagePath, req.file.buffer, {
        contentType: 'application/pdf',
        upsert: false,
      });
    if (uploadErr) throw uploadErr;

    const calDate = req.body?.cal_date || null;
    const dueDate = req.body?.due_date || null;
    await db.addCalibrationRecord(equipmentId, req.file.originalname, storagePath, calDate || undefined, dueDate || undefined);
    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.put('/api/calibration-records/:id', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { cal_date, due_date } = req.body || {};
    const rec = await db.getCalibrationRecordById(id);
    if (!rec) return res.status(404).json({ error: 'Record not found' });
    if (req.profile?.role === 'company_admin') {
      const eq = await db.getEquipmentById(rec.equipment_id, req.profile);
      if (!eq) return res.status(403).json({ error: 'Access denied' });
    }
    await db.updateCalibrationRecord(id, { cal_date: cal_date || null, due_date: due_date || null });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/calibration-records/:id/download', async (req, res) => {
  try {
    const rec = await db.getCalibrationRecordById(parseInt(req.params.id, 10));
    if (!rec) return res.status(404).send('File not found');
    if (req.profile?.role === 'company_admin') {
      const eq = await db.getEquipmentById(rec.equipment_id, req.profile);
      if (!eq) return res.status(403).send('Access denied');
    }
    const { data, error } = await supabase.storage
      .from(storageBucket)
      .createSignedUrl(rec.storage_path, 60); // 60 second expiry
    if (error || !data?.signedUrl) return res.status(404).send('File not found');

    res.redirect(302, data.signedUrl);
  } catch (err) {
    res.status(500).send(errorMessage(err));
  }
});

app.delete('/api/calibration-records/:id', async (req, res) => {
  try {
    const recId = parseInt(req.params.id, 10);
    const existing = await db.getCalibrationRecordById(recId);
    if (existing && req.profile?.role === 'company_admin') {
      const eq = await db.getEquipmentById(existing.equipment_id, req.profile);
      if (!eq) return res.status(403).json({ error: 'Access denied' });
    }
    const rec = await db.deleteCalibrationRecord(recId);
    if (rec?.storage_path) {
      await supabase.storage.from(storageBucket).remove([rec.storage_path]);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/calibration-records', async (req, res) => {
  try {
    const records = await db.getAllCalibrationRecords(req.profile, parseCompanyScope(req));
    res.json(records);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/calibration-records/download-batch', async (req, res) => {
  const { ids } = req.body as { ids?: number[] };
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: 'ids array required with at least one id' });
  }
  const records = await Promise.all(ids.map((id) => db.getCalibrationRecordById(id)));
  let valid = records.filter((r): r is NonNullable<typeof r> => r != null);
  if (req.profile?.role === 'company_admin') {
    const accessChecked: typeof valid = [];
    for (const rec of valid) {
      const eq = await db.getEquipmentById(rec.equipment_id, req.profile);
      if (eq) accessChecked.push(rec);
    }
    valid = accessChecked;
  }
  if (valid.length === 0) return res.status(404).json({ error: 'No valid records found' });

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="calibration-certificates-${Date.now()}.zip"`);

  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('error', () => res.end());
  archive.pipe(res);

  for (const rec of valid) {
    try {
      const { data, error } = await supabase.storage.from(storageBucket).download(rec.storage_path);
      if (error || !data) continue;
      const buffer = Buffer.from(await data.arrayBuffer());
      const safeName = rec.file_name.replace(/[^a-zA-Z0-9._-]/g, '_');
      const zipName = `${rec.equipment_id}_${safeName}`;
      archive.append(buffer, { name: zipName });
    } catch {
      // Skip failed downloads
    }
  }

  await archive.finalize();
});

// Equipment Requests
app.get('/api/equipment-requests', async (req, res) => {
  try {
    const status = req.query.status as 'pending' | 'approved' | 'rejected' | 'fulfilled' | undefined;
    const data = await db.getEquipmentRequests(status, req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/equipment-requests', async (req, res) => {
  try {
    const body = req.body as Record<string, unknown>;
    if (Array.isArray(body.lines) && body.lines.length > 0) {
      if (!req.profile) return res.status(401).json({ error: 'Unauthorized' });
      const id = await db.createEquipmentRequestWithLines(body as never);
      res.status(201).json({ ok: true, id });
    } else if (Array.isArray(body.equipment_ids)) {
      await db.createEquipmentRequestsBatch(body as never);
      res.status(201).json({ ok: true });
    } else {
      await db.createEquipmentRequest(body as never);
      res.status(201).json({ ok: true });
    }
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.post('/api/equipment-requests/:id/approve', async (req, res) => {
  try {
    const { reviewed_by } = req.body;
    if (!reviewed_by?.trim()) return res.status(400).json({ error: 'reviewed_by is required' });
    const reqData = await db.approveEquipmentRequest(parseInt(req.params.id, 10), reviewed_by.trim());
    if (!reqData.legacy) {
      return res.json({ ok: true });
    }
    const purposeParts = [`Building: ${reqData.building}`];
    if (reqData.room_number) purposeParts.push(`Room: ${reqData.room_number}`);
    purposeParts.push(`Equipment to test: #${reqData.equipment_number_to_test}`, `Dates: ${reqData.date_from} to ${reqData.date_to}`);
    const signOutId = await db.createSignOut({
      equipment_id: reqData.equipment_id,
      signed_out_by: reqData.requester_name,
      purpose: purposeParts.join(', '),
      building: reqData.building,
      room_number: reqData.room_number ?? undefined,
      equipment_number_to_test: reqData.equipment_number_to_test,
      date_from: reqData.date_from,
      date_to: reqData.date_to,
      equipment_request_id: parseInt(req.params.id, 10),
    });
    await db.addUsage({
      sign_out_id: signOutId,
      system_equipment: reqData.equipment_number_to_test,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.post('/api/equipment-requests/:id/fulfill', async (req, res) => {
  try {
    if (!req.profile) return res.status(401).json({ error: 'Unauthorized' });
    const role = req.profile.role;
    if (role !== 'super_admin' && role !== 'company_admin' && role !== 'equipment_manager') {
      return res.status(403).json({ error: 'Approver or equipment manager access required' });
    }
    const { reviewed_by, fulfillments } = req.body as { reviewed_by?: string; fulfillments?: { line_id: number; equipment_id: number }[] };
    if (!reviewed_by?.trim()) return res.status(400).json({ error: 'reviewed_by is required' });
    if (!Array.isArray(fulfillments) || fulfillments.length === 0) {
      return res.status(400).json({ error: 'fulfillments array required' });
    }
    await db.fulfillEquipmentRequest(req.profile, parseInt(req.params.id, 10), reviewed_by.trim(), fulfillments);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.patch('/api/equipment-requests/:id/lines/:lineId', async (req, res) => {
  try {
    if (!req.profile) return res.status(401).json({ error: 'Unauthorized' });
    const role = req.profile.role;
    if (role !== 'super_admin' && role !== 'company_admin' && role !== 'equipment_manager') {
      return res.status(403).json({ error: 'Approver or equipment manager access required' });
    }
    const { quantity } = req.body as { quantity?: number };
    if (quantity == null) return res.status(400).json({ error: 'quantity is required' });
    await db.updateRequestLineQuantity(parseInt(req.params.id, 10), parseInt(req.params.lineId, 10), Number(quantity));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.post('/api/equipment-requests/:id/reject', async (req, res) => {
  try {
    const { reviewed_by, comment } = req.body;
    if (!reviewed_by?.trim()) return res.status(400).json({ error: 'reviewed_by is required' });
    await db.rejectEquipmentRequest(parseInt(req.params.id, 10), reviewed_by.trim(), comment);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

// Admin-only routes (super_admin, company_admin)
function adminOnly(req: express.Request, res: express.Response, next: express.NextFunction) {
  const role = req.profile?.role;
  if (role !== 'super_admin' && role !== 'company_admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}

// Super admin only
function superAdminOnly(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.profile?.role !== 'super_admin') return res.status(403).json({ error: 'Super admin access required' });
  next();
}

// Company admin only (for onboarding)
function companyAdminOnly(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.profile?.role !== 'company_admin') return res.status(403).json({ error: 'Company admin access required' });
  next();
}

// Admin or equipment manager (for user creation within scope)
function adminOrEquipmentManager(req: express.Request, res: express.Response, next: express.NextFunction) {
  const role = req.profile?.role;
  if (role !== 'super_admin' && role !== 'company_admin' && role !== 'equipment_manager') {
    return res.status(403).json({ error: 'Admin or equipment manager access required' });
  }
  next();
}

app.get('/api/admin/profiles', adminOnly, async (req, res) => {
  try {
    const data = await db.getAllProfiles(req.profile);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.put('/api/admin/profiles/:id/role', adminOnly, async (req, res) => {
  try {
    const role = req.body.role as 'user' | 'equipment_manager' | 'company_admin' | 'super_admin';
    if (!['user', 'equipment_manager', 'company_admin', 'super_admin'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
    await db.updateProfileRole(parseInt(req.params.id, 10), role);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.put('/api/admin/profiles/:id', adminOnly, async (req, res) => {
  try {
    const { display_name, email, company_id } = req.body;
    const profileId = parseInt(req.params.id, 10);
    const p = await db.getProfileById(profileId);
    if (!p) return res.status(404).json({ error: 'Profile not found' });
    if (email !== undefined && email !== p.email) {
      const { error: authErr } = await supabase.auth.admin.updateUserById(p.auth_user_id, { email: email.trim().toLowerCase() });
      if (authErr) return res.status(400).json({ error: authErr.message });
    }
    await db.updateProfile(profileId, { display_name, email: email?.trim?.(), company_id });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/admin/profiles/:id/access', adminOnly, async (req, res) => {
  try {
    const data = await db.getProfileAccess(parseInt(req.params.id, 10));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.put('/api/admin/profiles/:id/access', adminOnly, async (req, res) => {
  try {
    const access = req.body.access as { site_id: number; department_id?: number | null; equipment_id?: number | null }[];
    if (!Array.isArray(access)) return res.status(400).json({ error: 'access must be an array' });
    await db.setProfileAccess(parseInt(req.params.id, 10), access);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.delete('/api/admin/profiles/:id', adminOnly, async (req, res) => {
  try {
    const profileId = parseInt(req.params.id, 10);
    const p = await db.getProfileById(profileId);
    if (!p) return res.status(404).json({ error: 'Profile not found' });
    await db.deleteProfile(profileId);
    try {
      await supabase.auth.admin.deleteUser(p.auth_user_id);
    } catch {
      // Auth user may already be deleted; ignore
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

/** Company admins may reset users in their company. Super admins may reset any non-admin. */
function passwordResetDenied(
  actor: Express.Request['profile'],
  target: { role: string; company_id?: number | null }
): string | null {
  if (!actor) return 'Admin access required';
  if (target.role !== 'user' && target.role !== 'equipment_manager') {
    return 'Passwords can only be reset for users and equipment managers';
  }
  if (actor.role === 'company_admin') {
    const sameCompany = actor.company_id != null
      && target.company_id != null
      && Number(actor.company_id) === Number(target.company_id);
    if (!sameCompany) return 'You can only reset passwords for users in your company';
  }
  return null;
}

/** Accept only the app's reset page so the recovery link cannot be pointed elsewhere. */
function passwordResetRedirect(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  const path = url.pathname.replace(/\/+$/, '') || '/';
  if (path !== '/reset-password') return null;
  return `${url.origin}/reset-password`;
}

app.post('/api/admin/profiles/:id/password', adminOnly, async (req, res) => {
  try {
    const profileId = parseInt(req.params.id, 10);
    if (!Number.isFinite(profileId)) return res.status(400).json({ error: 'Invalid profile id' });
    const password = typeof req.body?.password === 'string' ? req.body.password.trim() : '';
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters' });
    const target = await db.getProfileById(profileId);
    if (!target) return res.status(404).json({ error: 'Profile not found' });
    const denied = passwordResetDenied(req.profile, target);
    if (denied) return res.status(403).json({ error: denied });
    const { error: authErr } = await supabase.auth.admin.updateUserById(target.auth_user_id, { password });
    if (authErr) return res.status(400).json({ error: authErr.message });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.post('/api/admin/profiles/:id/send-password-reset', adminOnly, async (req, res) => {
  try {
    const profileId = parseInt(req.params.id, 10);
    if (!Number.isFinite(profileId)) return res.status(400).json({ error: 'Invalid profile id' });
    const redirectTo = passwordResetRedirect(req.body?.redirect_to);
    if (!redirectTo) return res.status(400).json({ error: 'A valid reset link is required' });
    const target = await db.getProfileById(profileId);
    if (!target) return res.status(404).json({ error: 'Profile not found' });
    const denied = passwordResetDenied(req.profile, target);
    if (denied) return res.status(403).json({ error: denied });
    if (!target.email?.trim()) return res.status(400).json({ error: 'User has no email address' });
    // Implicit flow puts the recovery session in the link itself. The default PKCE
    // flow would store the verifier on this server, and the user's browser could not open the link.
    const recoveryAuth = createClient(supabaseUrl, supabaseServiceKey, {
      auth: { flowType: 'implicit', persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    const { error: authErr } = await recoveryAuth.auth.resetPasswordForEmail(target.email.trim().toLowerCase(), { redirectTo });
    if (authErr) return res.status(400).json({ error: authErr.message });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/admin/sites', adminOnly, async (req, res) => {
  try {
    const data = await db.getSites(req.profile);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/admin/sites', adminOnly, async (req, res) => {
  try {
    const { name, company_id } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
    const companyId = req.profile?.role === 'super_admin' && company_id != null
      ? Number(company_id)
      : req.profile?.role === 'company_admin'
        ? (req.profile.company_id ?? await db.getDefaultCompanyId())
        : null;
    await db.createSite(name.trim(), companyId);
    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.put('/api/admin/sites/:id', adminOnly, async (req, res) => {
  try {
    const { name, company_id } = req.body;
    const id = parseInt(req.params.id, 10);
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
    const companyId = req.profile?.role === 'super_admin' && company_id != null ? Number(company_id) : undefined;
    await db.updateSite(id, name.trim(), companyId);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.delete('/api/admin/sites/:id', adminOnly, async (req, res) => {
  try {
    await db.deleteSite(parseInt(req.params.id, 10));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/departments', async (req, res) => {
  try {
    const data = await db.getDepartmentsForProfile(req.profile, parseCompanyScope(req));
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/admin/departments', adminOnly, async (req, res) => {
  try {
    const data = await db.getDepartments(req.profile);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/admin/departments', adminOnly, async (req, res) => {
  try {
    const { site_id, name } = req.body;
    if (!site_id || !name?.trim()) return res.status(400).json({ error: 'site_id and name are required' });
    await db.createDepartment(parseInt(String(site_id), 10), name.trim());
    res.status(201).json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.put('/api/admin/departments/:id', adminOnly, async (req, res) => {
  try {
    const { name, site_id } = req.body;
    const id = parseInt(req.params.id, 10);
    if (!name?.trim() || !site_id) return res.status(400).json({ error: 'name and site_id are required' });
    await db.updateDepartment(id, name.trim(), parseInt(String(site_id), 10));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.delete('/api/admin/departments/:id', adminOnly, async (req, res) => {
  try {
    await db.deleteDepartment(parseInt(req.params.id, 10));
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/admin/onboarding-status', companyAdminOnly, async (req, res) => {
  try {
    const profile = req.profile;
    let needsOnboarding = profile?.onboarding_complete !== true;
    if (profile?.company_id) {
      const sites = await db.getSites(profile);
      if (sites.length === 0) needsOnboarding = true;
    }
    res.json({ needsOnboarding });
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/admin/onboarding-complete', companyAdminOnly, async (req, res) => {
  try {
    if (!req.profile?.id) return res.status(400).json({ error: 'Profile not found' });
    await db.setOnboardingComplete(req.profile.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/admin/companies', superAdminOnly, async (_req, res) => {
  try {
    const data = await db.getAllCompanies();
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.get('/api/admin/companies/:id', adminOnly, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (req.profile?.role === 'company_admin' && req.profile.company_id !== id) return res.status(403).json({ error: 'Access denied' });
    const company = await db.getCompanyById(id);
    if (!company) return res.status(404).json({ error: 'Company not found' });
    res.json(company);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.put('/api/admin/companies/:id', adminOnly, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (req.profile?.role === 'company_admin' && req.profile.company_id !== id) return res.status(403).json({ error: 'Access denied' });
    const { name, contact_name, contact_email, contact_phone, address_line1, address_line2, address_city, address_state, address_zip, subscription_level, subscription_active } = req.body;
    await db.updateCompany(id, {
      name,
      contact_name,
      contact_email,
      contact_phone,
      address_line1,
      address_line2,
      address_city,
      address_state,
      address_zip,
      subscription_level,
      subscription_active,
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.get('/api/payments/orders', companyAdminOnly, async (req, res) => {
  try {
    const companyId = req.profile?.company_id;
    if (!companyId) return res.status(400).json({ error: 'Company not found' });
    const orders = await db.getSubscriptionOrders(companyId);
    res.json(orders);
  } catch (err) {
    res.status(500).json({ error: errorMessage(err) });
  }
});

app.post('/api/payments/process', companyAdminOnly, async (req, res) => {
  try {
    const companyId = req.profile?.company_id;
    if (!companyId) return res.status(400).json({ error: 'Company not found' });
    const { sourceId, amountCents, planName, idempotencyKey } = req.body;
    if (!sourceId || typeof amountCents !== 'number' || amountCents < 1) {
      return res.status(400).json({ error: 'sourceId and amountCents (positive) required' });
    }
    if (!squareClient) {
      return res.status(503).json({ error: 'Square payments not configured. Set SQUARE_ACCESS_TOKEN and SQUARE_LOCATION_ID.' });
    }
    const idemKey = idempotencyKey || `sub-${companyId}-${Date.now()}`;
    const response = await squareClient.payments.create({
      sourceId,
      idempotencyKey: idemKey,
      amountMoney: { amount: BigInt(amountCents), currency: 'USD' },
      locationId: squareLocationId!,
    });
    const result = response.body;
    if (response.statusCode !== 200 || !result.payment?.id) {
      return res.status(400).json({ error: (result as { errors?: { detail?: string }[] }).errors?.[0]?.detail || 'Payment failed' });
    }
    try {
      await db.createSubscriptionOrder(companyId, {
        square_payment_id: result.payment.id,
        amount_cents: amountCents,
        plan_name: planName || null,
        status: 'completed',
      });
    } catch {
      // Order record may fail if table doesn't exist; payment still succeeded
    }
    res.json({ ok: true, paymentId: result.payment.id });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err, 'Payment failed') });
  }
});

app.post('/api/admin/companies', superAdminOnly, async (req, res) => {
  try {
    const {
      name,
      contact_email,
      contact_name,
      contact_phone,
      address_line1,
      address_line2,
      address_city,
      address_state,
      address_zip,
      subscription_level,
      subscription_active,
      create_admin,
      admin_email,
      admin_password,
    } = req.body;
    if (!name?.trim()) return res.status(400).json({ error: 'name is required' });
    const contactEmail = contact_email?.trim?.() || (create_admin ? admin_email?.trim?.() : null) || null;
    const contactName = contact_name?.trim?.() || null;
    const companyId = await db.createCompany({
      name: name.trim(),
      contact_email: contactEmail,
      contact_name: contactName,
      contact_phone: contact_phone?.trim?.() || null,
      address_line1: address_line1?.trim?.() || null,
      address_line2: address_line2?.trim?.() || null,
      address_city: address_city?.trim?.() || null,
      address_state: address_state?.trim?.() || null,
      address_zip: address_zip?.trim?.() || null,
      subscription_level: typeof subscription_level === 'number' ? subscription_level : parseInt(String(subscription_level || '1'), 10) || 1,
      subscription_active: typeof subscription_active === 'boolean' ? subscription_active : true,
    });
    if (create_admin && admin_email?.trim() && admin_password?.trim() && companyId) {
      const { data: authUser, error: authErr } = await supabase.auth.admin.createUser({
        email: admin_email.trim().toLowerCase(),
        password: admin_password.trim(),
        email_confirm: true,
      });
      if (authErr) return res.status(400).json({ error: authErr.message });
      if (authUser?.user?.id) {
        const displayName = contactName || null;
        await db.createUserProfile(authUser.user.id, admin_email.trim().toLowerCase(), 'company_admin', req.profile, [], companyId, displayName);
      }
    }
    res.status(201).json({ ok: true, id: companyId });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.put('/api/admin/companies/:id/subscription', superAdminOnly, async (req, res) => {
  try {
    const { subscription_active, subscription_level } = req.body;
    const companyId = parseInt(req.params.id, 10);
    if (typeof subscription_active !== 'boolean') return res.status(400).json({ error: 'subscription_active (boolean) required' });
    await db.updateCompanySubscription(companyId, subscription_active, subscription_level);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.delete('/api/admin/companies/:id', superAdminOnly, async (req, res) => {
  try {
    const companyId = parseInt(req.params.id, 10);
    const { storagePaths, authUserIds } = await db.deleteCompany(companyId);
    const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'calibration-records';
    if (storagePaths.length) await supabase.storage.from(bucket).remove(storagePaths);
    for (const uid of authUserIds) {
      try { await supabase.auth.admin.deleteUser(uid); } catch { /* ignore */ }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.post('/api/admin/companies/:id/close', companyAdminOnly, async (req, res) => {
  try {
    const companyId = parseInt(req.params.id, 10);
    if (req.profile?.company_id !== companyId) return res.status(403).json({ error: 'Access denied' });
    const { confirm } = req.body;
    const company = await db.getCompanyById(companyId);
    if (!company) return res.status(404).json({ error: 'Company not found' });
    const expected = (company.name as string)?.trim().toUpperCase();
    const provided = (confirm ?? '').trim().toUpperCase();
    if (expected && provided !== expected) return res.status(400).json({ error: 'Type the company name exactly to confirm' });
    const { storagePaths, authUserIds } = await db.deleteCompany(companyId);
    const bucket = process.env.SUPABASE_STORAGE_BUCKET || 'calibration-records';
    if (storagePaths.length) await supabase.storage.from(bucket).remove(storagePaths);
    for (const uid of authUserIds) {
      try { await supabase.auth.admin.deleteUser(uid); } catch { /* ignore */ }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

app.post('/api/admin/users', adminOrEquipmentManager, async (req, res) => {
  try {
    const { email, password, access, role, company_id, display_name } = req.body;
    if (!email?.trim() || !password?.trim()) return res.status(400).json({ error: 'email and password are required' });
    const allowedRoles = ['user', 'equipment_manager', 'company_admin', 'super_admin'] as const;
    const assignedRole = allowedRoles.includes(role) ? role : 'user';
    const { data: authUser, error: authErr } = await supabase.auth.admin.createUser({
      email: email.trim().toLowerCase(),
      password: password.trim(),
      email_confirm: true,
    });
    if (authErr) return res.status(400).json({ error: authErr.message });
    if (!authUser?.user?.id) return res.status(500).json({ error: 'Failed to create user' });
    const nameTrim = typeof display_name === 'string' ? display_name.trim() : '';
    const profile = await db.createUserProfile(
      authUser.user.id,
      email.trim().toLowerCase(),
      assignedRole,
      req.profile,
      Array.isArray(access) ? access : [],
      company_id != null ? Number(company_id) : undefined,
      nameTrim || null
    );
    res.status(201).json({ id: profile.id, email: profile.email });
  } catch (err) {
    res.status(400).json({ error: errorMessage(err) });
  }
});

// Serve static files in production — inject public Supabase env into index.html so the client works
// when VITE_* vars were not present at build time (common on shared hosting).
const distPath = path.join(process.cwd(), 'dist');
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath, { index: false }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api')) return next();
    const indexPath = path.join(distPath, 'index.html');
    if (!fs.existsSync(indexPath)) return next();
    let html = fs.readFileSync(indexPath, 'utf8');
    const envUrl = process.env.VITE_SUPABASE_URL || process.env.SUPABASE_URL;
    const envAnon = process.env.VITE_SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY;
    const turnstileSiteKey = process.env.VITE_TURNSTILE_SITE_KEY;
    if (envUrl && envAnon) {
      const payload = JSON.stringify({
        VITE_SUPABASE_URL: envUrl,
        VITE_SUPABASE_ANON_KEY: envAnon,
        ...(turnstileSiteKey ? { VITE_TURNSTILE_SITE_KEY: turnstileSiteKey } : {}),
      });
      html = html.replace('<head>', `<head><script>window.__ENV__=${payload}</script>`);
    }
    res.type('html').send(html);
  });
}

const HOST = process.env.HOST ?? '0.0.0.0';
const server = app.listen(PORT, HOST, () => {
  console.log(`Equipment Inventory server listening on http://${HOST}:${PORT}`);
  console.log(`Using Supabase for database and storage`);
});
server.on('error', (err: NodeJS.ErrnoException) => {
  console.error('Server listen error:', err.message);
  process.exit(1);
});
