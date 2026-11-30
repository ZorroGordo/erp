-- Observaciones Ventas 30/11/26: N° de orden de compra del cliente (opcional),
-- requerido por SPSA en la factura.
ALTER TABLE "sales_orders" ADD COLUMN IF NOT EXISTS "purchaseOrderRef" TEXT;
ALTER TABLE "invoices" ADD COLUMN IF NOT EXISTS "purchaseOrderRef" TEXT;
