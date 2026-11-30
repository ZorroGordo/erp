import type { FastifyInstance } from 'fastify';
import { requireAnyOf } from '../../middleware/auth';
import { prisma } from '../../lib/prisma';
import { config } from '../../config';
import { buildGuiaPayload, validateGuiaForGre, emitirGuia } from './factpro';
import { emitInvoice, refreshInvoiceStatus, nextCorrelative, EmitError, facturasEnabled } from './emit';
import { buildGuiaPrefill, getGuiaConfig, saveGuiaConfig, sunatUnitCode, type GuiaConfigData } from './guia';

export async function invoicingRoutes(app: FastifyInstance) {
  app.get('/', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const q = req.query as { docType?: string; status?: string; paymentStatus?: string; from?: string; to?: string; page?: string; pageSize?: string };
    const page = parseInt(q.page ?? '1');
    const pageSize = parseInt(q.pageSize ?? '50');
    const where = {
      ...(q.docType       ? { docType: q.docType as never }             : {}),
      ...(q.status        ? { status: q.status as never }               : {}),
      ...(q.paymentStatus ? { paymentStatus: q.paymentStatus as never } : {}),
      ...(q.from || q.to  ? { issueDate: { ...(q.from ? { gte: new Date(q.from) } : {}), ...(q.to ? { lte: new Date(q.to) } : {}) } } : {}),
    };
    const [invoices, total] = await Promise.all([
      prisma.invoice.findMany({
        where, orderBy: { issueDate: 'desc' }, skip: (page-1)*pageSize, take: pageSize,
        include: { lines: true, salesOrder: { select: { orderNumber: true, id: true } }, customer: { select: { id: true, displayName: true, docNumber: true, category: true, paymentTermsDays: true, tradeName: true } } },
      }),
      prisma.invoice.count({ where }),
    ]);
    return reply.send({ data: invoices, meta: { total, page, pageSize, totalPages: Math.ceil(total/pageSize) } });
  });

  // ── GET pending orders (not yet invoiced) ────────────────────────────────
  app.get('/pending-orders', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const orders = await prisma.salesOrder.findMany({
      where: {
        status: { in: ['ACCEPTED', 'CONFIRMED', 'READY', 'IN_DELIVERY', 'DELIVERED'] as never[] },
        invoiceId: null,
      },
      include: {
        customer: { select: { id: true, displayName: true, docNumber: true, docType: true, email: true, category: true, paymentTermsDays: true, tradeName: true } },
        lines: { include: { product: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return reply.send({ data: orders });
  });

  // ── Monthly income summary ────────────────────────────────────────────────
  // GET /v1/invoices/summary?month=2026-02&customerType=B2B
  app.get('/summary', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const q = req.query as { month?: string; customerType?: 'B2B' | 'B2C' };

    const now      = new Date();
    const monthStr = q.month ?? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const [yearS, monthS] = monthStr.split('-');
    const year  = parseInt(yearS);
    const month = parseInt(monthS);

    const from = new Date(year, month - 1, 1);
    const to   = new Date(year, month, 1);   // first day of next month (exclusive upper bound)

    // B2B ≈ FACTURA (empresa con RUC), B2C ≈ BOLETA (persona natural)
    const docTypeFilter =
      q.customerType === 'B2B' ? { docType: { in: ['FACTURA'] as never[] } }
    : q.customerType === 'B2C' ? { docType: { in: ['BOLETA']  as never[] } }
    : { docType: { in: ['FACTURA', 'BOLETA'] as never[] } };

    const invoices = await prisma.invoice.findMany({
      where: {
        ...docTypeFilter,
        status:    { in: ['ACCEPTED', 'SENT'] as never[] },
        issueDate: { gte: from, lt: to },
      },
      select: { totalPen: true, subtotalPen: true, igvPen: true, docType: true },
    });

    const round = (n: number) => Math.round(n * 100) / 100;
    const total       = round(invoices.reduce((s, i) => s + Number(i.totalPen), 0));
    const subtotal    = round(invoices.reduce((s, i) => s + Number(i.subtotalPen), 0));
    const igv         = round(invoices.reduce((s, i) => s + Number(i.igvPen), 0));
    const facturaTotal = round(invoices.filter(i => i.docType === 'FACTURA').reduce((s, i) => s + Number(i.totalPen), 0));
    const boletaTotal  = round(invoices.filter(i => i.docType === 'BOLETA').reduce((s, i) => s + Number(i.totalPen), 0));

    return reply.send({
      data: {
        month:        monthStr,
        customerType: q.customerType ?? 'all',
        totalIncome:  total,
        subtotal,
        igv,
        breakdown:    { factura: facturaTotal, boleta: boletaTotal },
        invoiceCount: invoices.length,
      },
    });
  });

  app.get('/:id', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SALES_AGENT', 'OPS_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const invoice = await prisma.invoice.findUnique({ where: { id }, include: { lines: true, salesOrder: { select: { orderNumber: true } } } });
    if (!invoice) return reply.code(404).send({ error: 'NOT_FOUND' });
    return reply.send({ data: invoice });
  });

  // ── Create draft invoice ──────────────────────────────────────────────────
  app.post('/', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const body = req.body as {
      docType:      'FACTURA' | 'BOLETA' | 'NOTA_CREDITO' | 'NOTA_DEBITO' | 'GUIA_REMISION';
      entityId?:    string;   // optional: linked customer id
      entityDocNo:  string;   // RUC, DNI, CE, Pasaporte
      entityName:   string;
      entityEmail?: string;   // optional: for Factpro delivery + CRM
      currency?:    string;
      paymentDueDays?: number;
      salesOrderId?:  string;
      purchaseOrderRef?: string;
      items: {
        description:  string;
        productId?:   string;
        qty:          number;
        unitPrice:    number;   // before IGV
        igvRate?:     number;   // default 0.18
      }[];
    };

    if (body.docType === 'GUIA_REMISION') {
      return reply.code(400).send({ error: 'USE_GUIA_ENDPOINT', message: 'La guía de remisión se genera desde el pedido (Ventas → Generar guía)' });
    }
    if (!body.items?.length) return reply.code(400).send({ error: 'items required' });
    // For BOLETA, entity details are optional (anonymous emission allowed)
    if (body.docType !== 'BOLETA') {
      if (!body.entityDocNo) return reply.code(400).send({ error: 'entityDocNo required' });
      if (!body.entityName)  return reply.code(400).send({ error: 'entityName required' });
    }

    const igvRate    = 0.18;
    const currency   = body.currency ?? 'PEN';
    const docType    = body.docType  ?? 'FACTURA';

    // Auto-compute series based on docType
    const series = docType === 'BOLETA'       ? config.FACTPRO_SERIE_BOLETA
                 : docType === 'NOTA_CREDITO' ? `FC${config.FACTPRO_SERIE_FACTURA.slice(1)}`
                 : config.FACTPRO_SERIE_FACTURA;

    // Auto-increment correlative within series (máximo numérico)
    const correlative = await nextCorrelative(series);

    // Compute line totals
    const computedLines = body.items.map(item => {
      const rate     = item.igvRate ?? igvRate;
      const qty      = item.qty;
      const subtotal = Math.round(item.unitPrice * qty * 100) / 100;
      const igv      = Math.round(subtotal * rate * 100) / 100;
      const total    = Math.round((subtotal + igv) * 100) / 100;
      return { ...item, subtotal, igv, total, igvRate: rate };
    });

    const subtotalPen = computedLines.reduce((s, l) => s + l.subtotal, 0);
    const igvPen      = computedLines.reduce((s, l) => s + l.igv, 0);
    const totalPen    = computedLines.reduce((s, l) => s + l.total, 0);

    const dueDate = body.paymentDueDays != null
      ? new Date(Date.now() + body.paymentDueDays * 86400_000)
      : undefined;

    const invoice = await prisma.invoice.create({
      data: {
        docType:      docType as never,
        series,
        correlative,
        issueDate:    new Date(),
        entityType:   'CUSTOMER' as never,
        entityId:     body.entityId || null,
        entityDocNo:  body.entityDocNo ?? '',
        entityName:   body.entityName  ?? '',
        entityEmail:  body.entityEmail  ?? null,
        subtotalPen,
        igvPen,
        totalPen,
        currency,
        status:       'DRAFT' as never,
        salesOrderId: body.salesOrderId ?? null,
        purchaseOrderRef: body.purchaseOrderRef?.trim() || null,
        paymentDueDate: dueDate,
        createdBy:    (req as any).user?.sub ?? 'system',
        lines: {
          create: computedLines.map(l => ({
            description: l.description,
            productId:   l.productId ?? null,
            qty:         l.qty,
            unitPrice:   l.unitPrice,
            igvRate:     l.igvRate,
            subtotal:    l.subtotal,
            igv:         l.igv,
            total:       l.total,
          })),
        },
      },
      include: { lines: true },
    });

    return reply.code(201).send({ data: invoice });
  });

  // ── PATCH /:id — edit draft invoice ──────────────────────────────────────
  // Observaciones Ventas 30/11/26: SALES_MGR también edita el borrador (ajustar
  // cantidades a lo que el cliente recibió antes de emitir la factura).
  app.patch('/:id', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const invoice = await prisma.invoice.findUnique({ where: { id }, include: { lines: true } });
    if (!invoice) return reply.code(404).send({ error: 'NOT_FOUND' });
    if (invoice.status !== 'DRAFT') return reply.code(422).send({ error: 'ONLY_DRAFT_EDITABLE', message: 'Solo se pueden editar facturas en borrador' });

    const body = req.body as {
      entityDocNo?: string;
      entityName?: string;
      entityEmail?: string;
      entityId?: string;
      paymentDueDays?: number;
      salesOrderId?: string;
      purchaseOrderRef?: string | null;
      items?: { description: string; productId?: string; qty: number; unitPrice: number; igvRate?: number }[];
    };
    const ocData = body.purchaseOrderRef !== undefined ? { purchaseOrderRef: body.purchaseOrderRef?.trim() || null } : {};

    const igvRate = 0.18;
    let lineData: any = undefined;

    if (body.items?.length) {
      // Delete existing lines and recreate
      await prisma.invoiceLineItem.deleteMany({ where: { invoiceId: id } });
      const computedLines = body.items.map(item => {
        const rate = item.igvRate ?? igvRate;
        const subtotal = Math.round(item.unitPrice * item.qty * 100) / 100;
        const igv = Math.round(subtotal * rate * 100) / 100;
        const total = Math.round((subtotal + igv) * 100) / 100;
        return { description: item.description, productId: item.productId ?? null, qty: item.qty, unitPrice: item.unitPrice, igvRate: rate, subtotal, igv, total };
      });
      lineData = { create: computedLines };
      const subtotalPen = computedLines.reduce((s, l) => s + l.subtotal, 0);
      const igvPen = computedLines.reduce((s, l) => s + l.igv, 0);
      const totalPen = computedLines.reduce((s, l) => s + l.total, 0);
      const dueDate = body.paymentDueDays != null ? new Date(Date.now() + body.paymentDueDays * 86400_000) : undefined;

      const updated = await prisma.invoice.update({
        where: { id },
        data: {
          ...(body.entityDocNo !== undefined ? { entityDocNo: body.entityDocNo } : {}),
          ...(body.entityName  !== undefined ? { entityName:  body.entityName }  : {}),
          ...(body.entityEmail !== undefined ? { entityEmail: body.entityEmail }  : {}),
          ...(body.entityId    !== undefined ? { entityId:    body.entityId }     : {}),
          ...(body.salesOrderId !== undefined ? { salesOrderId: body.salesOrderId } : {}),
          ...(dueDate ? { paymentDueDate: dueDate } : {}),
          ...ocData,
          subtotalPen, igvPen, totalPen,
          lines: lineData,
        },
        include: { lines: true },
      });
      return reply.send({ data: updated });
    }

    // Update metadata only (no line changes)
    const dueDate = body.paymentDueDays != null ? new Date(Date.now() + body.paymentDueDays * 86400_000) : undefined;
    const updated = await prisma.invoice.update({
      where: { id },
      data: {
        ...(body.entityDocNo !== undefined ? { entityDocNo: body.entityDocNo } : {}),
        ...(body.entityName  !== undefined ? { entityName:  body.entityName }  : {}),
        ...(body.entityEmail !== undefined ? { entityEmail: body.entityEmail }  : {}),
        ...(body.entityId    !== undefined ? { entityId:    body.entityId }     : {}),
        ...(body.salesOrderId !== undefined ? { salesOrderId: body.salesOrderId } : {}),
        ...(dueDate ? { paymentDueDate: dueDate } : {}),
        ...ocData,
      },
      include: { lines: true },
    });
    return reply.send({ data: updated });
  });

  // ── POST /from-orders — create invoices from sales orders (bulk) ─────────
  app.post('/from-orders', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const body = req.body as { orderIds: string[]; emitAfter?: boolean };
    if (!body.orderIds?.length) return reply.code(400).send({ error: 'orderIds required' });

    const orders = await prisma.salesOrder.findMany({
      where: { id: { in: body.orderIds } },
      include: { customer: true, lines: { include: { product: true } } },
    });

    const results: any[] = [];
    for (const order of orders) {
      if (order.invoiceId) { results.push({ orderId: order.id, error: 'ALREADY_INVOICED' }); continue; }

      // invoiceType 'GUIA' (solo guía, se factura después de la entrega) → FACTURA
      const docType = order.invoiceType === 'BOLETA' ? 'BOLETA' : 'FACTURA';
      const series = docType === 'BOLETA' ? config.FACTPRO_SERIE_BOLETA : config.FACTPRO_SERIE_FACTURA;
      const correlative = await nextCorrelative(series);

      const igvRate = 0.18;
      const computedLines = order.lines.map(line => {
        const unitPrice = Number(line.unitPrice);
        const qty = Number(line.qty);
        const subtotal = Math.round(unitPrice * qty * 100) / 100;
        const igv = Math.round(subtotal * igvRate * 100) / 100;
        const total = Math.round((subtotal + igv) * 100) / 100;
        return {
          description: line.product?.name ?? `Producto ${line.productId?.slice(-6)}`,
          productId: line.productId,
          qty, unitPrice, igvRate, subtotal, igv, total,
        };
      });

      const subtotalPen = computedLines.reduce((s, l) => s + l.subtotal, 0);
      const igvPen = computedLines.reduce((s, l) => s + l.igv, 0);
      const totalPen = computedLines.reduce((s, l) => s + l.total, 0);

      // Credit condition chosen on the order wins; fall back to the customer's terms.
      const dueDate = (order as any).paymentDueDate
        ? new Date((order as any).paymentDueDate)
        : order.customer?.paymentTermsDays
          ? new Date(Date.now() + order.customer.paymentTermsDays * 86400_000)
          : undefined;

      const invoice = await prisma.invoice.create({
        data: {
          docType: docType as never,
          series, correlative,
          issueDate: new Date(),
          entityType: 'CUSTOMER' as never,
          entityId: order.customerId,
          entityDocNo: order.customer?.docNumber ?? '',
          entityName: order.customer?.displayName ?? '',
          entityEmail: order.customer?.email ?? null,
          subtotalPen, igvPen, totalPen,
          currency: order.currency,
          status: 'DRAFT' as never,
          salesOrderId: order.id,
          purchaseOrderRef: (order as any).purchaseOrderRef ?? null,
          paymentDueDate: dueDate,
          createdBy: (req as any).user?.sub ?? 'system',
          lines: { create: computedLines.map(l => ({ description: l.description, productId: l.productId, qty: l.qty, unitPrice: l.unitPrice, igvRate: l.igvRate, subtotal: l.subtotal, igv: l.igv, total: l.total })) },
        },
        include: { lines: true },
      });

      // Link invoice back to order
      await prisma.salesOrder.update({ where: { id: order.id }, data: { invoiceId: invoice.id } });

      // Emit if requested
      if (body.emitAfter) {
        try {
          const r = await emitInvoice(invoice.id);
          results.push({ orderId: order.id, invoiceId: invoice.id, status: r.status, error: r.status === 'REJECTED' ? r.invoice.rejectionReason : undefined });
        } catch (err: any) {
          results.push({ orderId: order.id, invoiceId: invoice.id, status: 'ERROR', error: err.message });
        }
      } else {
        results.push({ orderId: order.id, invoiceId: invoice.id, status: 'DRAFT' });
      }
    }

    return reply.send({ data: results });
  });

  // ── Emit to SUNAT via Factpro ─────────────────────────────────────────────
  app.post('/:id/emit', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const r = await emitInvoice(id);
      return reply.send({ data: r.factpro, invoice: r.invoice, status: r.status, accepted: r.status !== 'REJECTED' });
    } catch (err: any) {
      if (err instanceof EmitError) return reply.code(err.statusCode).send({ error: err.code, message: err.message, detail: err.message });
      throw err;
    }
  });

  // ── POST /:id/refresh-status — consultar estado SUNAT en Factpro ─────────
  app.post('/:id/refresh-status', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const r = await refreshInvoiceStatus(id);
      return reply.send({ data: r.invoice, status: r.status });
    } catch (err: any) {
      if (err instanceof EmitError) return reply.code(err.statusCode).send({ error: err.code, message: err.message });
      throw err;
    }
  });

  // ── POST /refresh-sent — actualizar todos los comprobantes «Enviados» ────
  app.post('/refresh-sent', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SUPER_ADMIN')] }, async (_req, reply) => {
    const sent = await prisma.invoice.findMany({
      where: { status: 'SENT' as never, docType: { in: ['FACTURA', 'BOLETA'] as never[] } },
      select: { id: true }, orderBy: { issueDate: 'desc' }, take: 50,
    });
    const out: { id: string; status?: string; error?: string }[] = [];
    for (const { id } of sent) {
      try { out.push({ id, status: (await refreshInvoiceStatus(id)).status }); }
      catch (err: any) { out.push({ id, error: err.message }); }
    }
    return reply.send({ data: out });
  });

  // ── Guía de Remisión (remitente) ─────────────────────────────────────────
  // Fase A (Sprint C 10/2026): se genera desde Ventas como representación
  // INTERNA, en estado DRAFT. No se envía a SUNAT (la GRE electrónica vía
  // Factpro es la fase B). /emit rechaza las guías para que nunca salgan como
  // factura 01.
  const GUIA_ROLES = ['ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'SALES_AGENT', 'OPS_MGR', 'SUPER_ADMIN'] as const;
  const GUIA_BLOCKED_ORDER_STATUSES = ['DRAFT', 'CART', 'PENDING_PAYMENT', 'CANCELLED', 'REFUNDED'];

  // GET /guia-config — valores por defecto (partida, vehículo, conductor)
  app.get('/guia-config', { preHandler: [requireAnyOf(...GUIA_ROLES)] }, async (_req, reply) => {
    return reply.send({ data: { ...(await getGuiaConfig()), companyRuc: config.COMPANY_RUC, companyName: config.COMPANY_NAME, greEnabled: process.env.FACTPRO_GRE_ENABLED === 'true', facturasEnabled: facturasEnabled() } });
  });

  // PUT /guia-config
  app.put('/guia-config', { preHandler: [requireAnyOf('FINANCE_MGR', 'SALES_MGR', 'OPS_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const saved = await saveGuiaConfig(req.body as GuiaConfigData, req.actor?.sub);
    return reply.send({ data: saved });
  });

  // GET /guia-remision/prefill/:orderId — datos del pedido listos para el formulario
  app.get('/guia-remision/prefill/:orderId', { preHandler: [requireAnyOf(...GUIA_ROLES)] }, async (req, reply) => {
    const { orderId } = req.params as { orderId: string };
    const prefill = await buildGuiaPrefill(orderId);
    if (!prefill) return reply.code(404).send({ error: 'NOT_FOUND', message: 'Pedido no encontrado' });
    return reply.send({ data: prefill });
  });

  type GuiaCreateInput = {
    salesOrderId: string;
    movementType?: string;  // VENTA|COMPRA|TRASLADO|DEVOLUCION|OTROS
    senderName?: string;
    senderAddress: string;      // punto de partida
    originUbigeo?: string;
    recipientName: string;
    recipientDocNo?: string;
    recipientAddress: string;   // punto de llegada
    destUbigeo?: string;
    startDate?: string;         // fecha de inicio del traslado (YYYY-MM-DD)
    issueDate?: string;
    transportMode?: '01' | '02';
    transportistName?: string;  // transporte público: razón social del transportista
    transportistRuc?: string;
    transportistPlate?: string;
    transportistLicense?: string;
    driverDocNo?: string;
    driverName?: string;
    grossWeight?: number;
    weightUnit?: string;
    packages?: number;
    goodsDescription?: string;
    items?: { productId?: string; description: string; qty: number; unitCode?: string }[];
    saveAsDefault?: boolean;
  };

  class GuiaCreateError extends Error {
    constructor(public statusCode: number, public code: string, message: string, public data?: unknown) { super(message); }
  }

  // Crea la guía (borrador interno, sin envío a SUNAT) de un pedido. La usan
  // POST /guia-remision (una) y POST /guia-remision/bulk (masiva).
  async function createGuia(body: GuiaCreateInput, actorId: string) {
    if (!body.salesOrderId) throw new GuiaCreateError(400, 'salesOrderId required', 'Falta el pedido');
    if (!body.senderAddress?.trim())    throw new GuiaCreateError(400, 'senderAddress required', 'Falta el punto de partida');
    if (!body.recipientAddress?.trim()) throw new GuiaCreateError(400, 'recipientAddress required', 'Falta el punto de llegada');
    const mode = body.transportMode === '01' ? '01' : '02';

    const order = await prisma.salesOrder.findUnique({
      where: { id: body.salesOrderId },
      include: { customer: true, lines: { include: { product: true } } },
    });
    if (!order) throw new GuiaCreateError(404, 'NOT_FOUND', 'Pedido no encontrado');
    // Comentarios ERP Ventas 17/11/26: los pedidos B2B se quedan en «Borrador»
    // (aceptar exige pago y muchos se cobran después de la entrega), así que la
    // guía también se permite desde un borrador B2B. E-commerce sigue exigiendo
    // que el pedido esté aceptado.
    const draftB2B = (order.status as string) === 'DRAFT' && (order.channel as string) !== 'ECOMMERCE';
    if (!draftB2B && GUIA_BLOCKED_ORDER_STATUSES.includes(order.status as string)) {
      throw new GuiaCreateError(422, 'ORDER_NOT_READY', 'El pedido debe estar aceptado para generar la guía');
    }

    const existing = await prisma.invoice.findFirst({
      where: { salesOrderId: order.id, docType: 'GUIA_REMISION', status: { not: 'VOIDED' } },
      select: { id: true, series: true, correlative: true },
    });
    if (existing) {
      throw new GuiaCreateError(409, 'GUIA_EXISTS', `El pedido ya tiene la guía ${existing.series}-${existing.correlative}`, existing);
    }

    // Series/correlativo propios de la guía
    const series = process.env.GUIA_REMISION_SERIE ?? 'T001';
    const lastGuia = await prisma.invoice.findFirst({
      where: { docType: 'GUIA_REMISION', series },
      orderBy: { correlative: 'desc' },
      select: { correlative: true },
    });
    const correlative = String((parseInt(lastGuia?.correlative ?? '0', 10) || 0) + 1).padStart(8, '0');

    // Ítems: los del formulario (cantidades editables) o los del pedido
    const priceByProduct = new Map(order.lines.map(l => [l.productId, Number(l.unitPrice)]));
    const items = (body.items?.length ? body.items : order.lines.map(l => ({
      productId: l.productId, description: l.product?.name ?? 'Producto', qty: Number(l.qty),
      unitCode: sunatUnitCode(l.product?.unitOfSale),
    }))).filter(i => Number(i.qty) > 0);
    if (!items.length) throw new GuiaCreateError(400, 'items required', 'La guía no tiene ítems');

    const lineItems = items.map(i => {
      const unitPrice = i.productId ? (priceByProduct.get(i.productId) ?? 0) : 0;
      const subtotal = Math.round(unitPrice * Number(i.qty) * 100) / 100;
      return {
        productId: i.productId ?? null, description: i.description, qty: Number(i.qty),
        unitCode: i.unitCode ?? 'NIU', unitPrice, igvRate: 0, subtotal, igv: 0, total: subtotal,
      };
    });
    const autoGoods = items.map(i => `${Number(i.qty)} x ${i.description}`).join('; ');

    const guia = await prisma.invoice.create({
      data: {
        docType: 'GUIA_REMISION',
        series,
        correlative,
        issueDate: body.issueDate ? new Date(body.issueDate) : new Date(),
        entityType: 'CUSTOMER',
        entityId: order.customerId,
        entityDocNo: body.recipientDocNo?.trim() || order.customer?.docNumber || '',
        entityName: body.recipientName?.trim() || order.customer?.displayName || '',
        entityEmail: order.customer?.email ?? null,
        // La guía no es un comprobante de pago: montos en 0 para que no sume a ingresos.
        subtotalPen: 0,
        igvPen: 0,
        totalPen: 0,
        status: 'DRAFT',
        salesOrderId: order.id,
        guiaMovementType: (body.movementType ?? 'VENTA') as any,
        guiaSenderName: body.senderName?.trim() || config.COMPANY_NAME,
        guiaSenderAddress: body.senderAddress.trim(),
        guiaRecipientName: body.recipientName?.trim() || order.customer?.displayName || '',
        guiaRecipientAddress: body.recipientAddress.trim(),
        guiaOriginUbigeo: body.originUbigeo?.trim() || null,
        guiaDestUbigeo: body.destUbigeo?.trim() || null,
        guiaStartDate: body.startDate ? new Date(`${body.startDate}T12:00:00-05:00`) : (order.deliveryDate ?? new Date()),
        guiaTransportMode: mode,
        guiaTransportistName: mode === '01' ? (body.transportistName?.trim() || null) : null,
        guiaTransportistRuc:  mode === '01' ? (body.transportistRuc?.trim() || null) : null,
        guiaTransportistPlate: body.transportistPlate?.trim() || null,
        guiaTransportistLicense: body.transportistLicense?.trim() || null,
        guiaDriverDocNo: body.driverDocNo?.trim() || null,
        guiaDriverName: body.driverName?.trim() || null,
        guiaGrossWeight: body.grossWeight != null && !Number.isNaN(Number(body.grossWeight)) ? Number(body.grossWeight) : null,
        guiaWeightUnit: body.weightUnit === 'TNE' ? 'TNE' : 'KGM',
        guiaPackages: body.packages != null && Number(body.packages) > 0 ? Math.round(Number(body.packages)) : null,
        guiaGoodsDescription: body.goodsDescription?.trim() || autoGoods,
        createdBy: actorId,
        lines: { create: lineItems },
      },
      include: { lines: true, salesOrder: { select: { orderNumber: true, id: true } } },
    });

    // Un pedido aceptado/confirmado pasa a "Listo"; nunca retrocede uno que
    // ya está en camino o entregado.
    if (['DRAFT', 'ACCEPTED', 'CONFIRMED', 'PAID', 'IN_PRODUCTION'].includes(order.status as string)) {
      await prisma.salesOrder.update({ where: { id: order.id }, data: { status: 'READY' as any } });
    }

    if (body.saveAsDefault) {
      await saveGuiaConfig({
        ...(await getGuiaConfig()),
        partidaAddress: body.senderAddress,
        partidaUbigeo:  body.originUbigeo,
        transportMode:  mode,
        vehiclePlate:   body.transportistPlate,
        driverDocNo:    body.driverDocNo,
        driverName:     body.driverName,
        driverLicense:  body.transportistLicense,
        carrierRuc:     body.transportistRuc,
        carrierName:    body.transportistName,
      }, actorId).catch(err => app.log.warn({ err }, 'guia-config save failed'));
    }

    return guia;
  }

  // POST /guia-remision — crear la guía de un pedido
  app.post('/guia-remision', { preHandler: [requireAnyOf(...GUIA_ROLES)] }, async (req, reply) => {
    try {
      const guia = await createGuia(req.body as GuiaCreateInput, req.actor!.sub);
      return reply.code(201).send({ data: guia });
    } catch (err) {
      if (err instanceof GuiaCreateError) return reply.code(err.statusCode).send({ error: err.code, message: err.message, data: err.data });
      throw err;
    }
  });

  // POST /guia-remision/bulk — guías masivas desde Ventas (Comentarios ERP 09/11/26)
  // Genera, antes de facturar, la guía interna (borrador, SIN envío a SUNAT) de
  // varios pedidos a la vez. Cada guía toma los datos pre-llenados del pedido
  // (destinatario, llegada, ítems, peso) y comparte motivo, fecha de traslado y
  // transporte. Los pedidos que ya tienen guía o no tienen dirección de
  // llegada se saltan con su motivo. Secuencial para que el
  // correlativo T001 no choque.
  app.post('/guia-remision/bulk', { preHandler: [requireAnyOf(...GUIA_ROLES)] }, async (req, reply) => {
    const body = req.body as {
      orderIds: string[];
      movementType?: string;
      startDate?: string;          // YYYY-MM-DD; si falta, la fecha de entrega de cada pedido
      senderAddress?: string;
      originUbigeo?: string;
      transportMode?: '01' | '02';
      transportistName?: string;
      transportistRuc?: string;
      transportistPlate?: string;
      transportistLicense?: string;
      driverDocNo?: string;
      driverName?: string;
      saveAsDefault?: boolean;
    };
    const ids = [...new Set((body.orderIds ?? []).filter(Boolean))];
    if (!ids.length) return reply.code(400).send({ error: 'orderIds required', message: 'Selecciona al menos un pedido' });
    if (ids.length > 200) return reply.code(400).send({ error: 'TOO_MANY', message: 'Máximo 200 pedidos por lote' });

    const results: { orderId: string; orderNumber?: string; ok: boolean; guia?: { id: string; series: string; correlative: string }; error?: string }[] = [];
    let savedDefault = false;
    for (const orderId of ids) {
      const prefill = await buildGuiaPrefill(orderId);
      if (!prefill) { results.push({ orderId, ok: false, error: 'Pedido no encontrado' }); continue; }
      const orderNumber = prefill.order.orderNumber;
      if (prefill.existingGuia) {
        results.push({ orderId, orderNumber, ok: false, error: `Ya tiene la guía ${prefill.existingGuia.series}-${prefill.existingGuia.correlative}` });
        continue;
      }
      const t = prefill.transport;
      const mode = body.transportMode ?? (t.mode === '01' ? '01' : '02');
      try {
        const guia = await createGuia({
          salesOrderId:        orderId,
          movementType:        body.movementType ?? 'VENTA',
          senderAddress:       body.senderAddress?.trim() || prefill.partida.address,
          originUbigeo:        body.originUbigeo?.trim() || prefill.partida.ubigeo,
          recipientName:       prefill.recipient.name,
          recipientDocNo:      prefill.recipient.docNo,
          recipientAddress:    prefill.llegada.address,
          destUbigeo:          prefill.llegada.ubigeo,
          startDate:           body.startDate || prefill.startDate,
          transportMode:       mode,
          transportistName:    body.transportistName ?? t.carrierName,
          transportistRuc:     body.transportistRuc ?? t.carrierRuc,
          transportistPlate:   body.transportistPlate ?? t.vehiclePlate,
          transportistLicense: body.transportistLicense ?? t.driverLicense,
          driverDocNo:         body.driverDocNo ?? t.driverDocNo,
          driverName:          body.driverName ?? t.driverName,
          grossWeight:         prefill.grossWeightKg ?? undefined,
          weightUnit:          'KGM',
          items:               prefill.items.map(i => ({ productId: i.productId, description: i.description, qty: i.qty, unitCode: i.unitCode })),
          saveAsDefault:       !!body.saveAsDefault && !savedDefault,
        }, req.actor!.sub);
        if (body.saveAsDefault) savedDefault = true;
        results.push({ orderId, orderNumber, ok: true, guia: { id: guia.id, series: guia.series, correlative: guia.correlative } });
      } catch (err: any) {
        if (!(err instanceof GuiaCreateError)) req.log.error({ err, orderId }, 'bulk guía failed');
        results.push({ orderId, orderNumber, ok: false, error: err instanceof GuiaCreateError ? err.message : 'Error inesperado al generar la guía' });
      }
    }
    const created = results.filter(r => r.ok).length;
    return reply.send({ data: results, created, skipped: results.length - created });
  });

  // POST /guia-remision/:id/emitir — GRE remitente electrónica vía Factpro (fase B)
  // Apagada hasta que FACTPRO_GRE_ENABLED=true (GRE activada en Factpro).
  app.post('/guia-remision/:id/emitir', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'OPS_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    if (process.env.FACTPRO_GRE_ENABLED !== 'true') {
      return reply.code(503).send({ error: 'GRE_DISABLED', message: 'La guía electrónica aún no está activada (FACTPRO_GRE_ENABLED)' });
    }
    const { id } = req.params as { id: string };
    const guia = await prisma.invoice.findUnique({ where: { id }, include: { lines: true } });
    if (!guia || guia.docType !== 'GUIA_REMISION') return reply.code(404).send({ error: 'NOT_FOUND' });
    if (guia.status === 'ACCEPTED') return reply.code(422).send({ error: 'ALREADY_EMITTED', message: 'La guía ya fue aceptada por SUNAT' });
    if (guia.status === 'VOIDED')   return reply.code(422).send({ error: 'GUIA_VOIDED', message: 'La guía está anulada' });
    if (guia.status === 'SENT')     return reply.code(422).send({ error: 'IN_PROGRESS', message: 'La guía ya se envió; espera la respuesta de SUNAT' });

    const payload = buildGuiaPayload(guia as any);
    const problems = validateGuiaForGre(payload);
    if (problems.length) return reply.code(422).send({ error: 'GUIA_INCOMPLETE', message: problems.join(' · '), problems });

    await prisma.invoice.update({ where: { id }, data: { status: 'SENT' as never, rejectionReason: null } });
    let res;
    try {
      res = await emitirGuia(payload);
    } catch (err: any) {
      await prisma.invoice.update({ where: { id }, data: { status: 'REJECTED', rejectionReason: err.message, cdrResponse: (err.detail ?? null) as never } });
      return reply.code(err.statusCode ?? 502).send({ error: 'FACTPRO_ERROR', message: err.message, detail: err.detail });
    }
    const estado = (res.data?.descripcion_estado ?? '').toUpperCase();
    const status = res.exito === false || estado.includes('RECHAZ') ? 'REJECTED'
                 : estado.includes('ACEPT') ? 'ACCEPTED'
                 : 'SENT';   // REGISTRADO / PENDIENTE: SUNAT responde de forma asíncrona
    const updated = await prisma.invoice.update({
      where: { id },
      data: {
        status: status as never,
        hashCpe: res.data?.hash ?? null,
        qrCodeUrl: res.data?.qr ?? null,
        pdfUrl: res.archivos?.pdf || null,
        xmlUrl: res.archivos?.xml || null,
        cdrResponse: res as never,
        rejectionReason: status === 'REJECTED' ? (res.mensaje ?? (estado || 'Rechazado por SUNAT')) : null,
      },
    });
    return reply.send({ data: updated, factpro: res, status });
  });

  // POST /guia-remision/:id/anular — anular una guía interna (borrador)
  app.post('/guia-remision/:id/anular', { preHandler: [requireAnyOf('ACCOUNTANT', 'FINANCE_MGR', 'SALES_MGR', 'OPS_MGR', 'SUPER_ADMIN')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const guia = await prisma.invoice.findUnique({ where: { id }, select: { id: true, docType: true, status: true } });
    if (!guia || guia.docType !== 'GUIA_REMISION') return reply.code(404).send({ error: 'NOT_FOUND' });
    if (guia.status === 'VOIDED') return reply.send({ data: guia });
    if (guia.status !== 'DRAFT') {
      return reply.code(422).send({ error: 'ONLY_DRAFT', message: 'Solo se puede anular una guía interna (no electrónica)' });
    }
    const updated = await prisma.invoice.update({ where: { id }, data: { status: 'VOIDED', voidedAt: new Date() } });
    return reply.send({ data: updated });
  });

}
