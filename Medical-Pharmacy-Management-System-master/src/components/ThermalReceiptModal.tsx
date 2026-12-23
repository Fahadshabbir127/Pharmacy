import { storeNameOf } from '../lib/branding';
import React from 'react';
import { SaleHeader, SystemSettings } from '../types';
import { Printer, X, Download, CheckCircle, Pill } from 'lucide-react';

/** Receipt paper width (the thermal printer's driver does the rest). */
const RECEIPT_PAGE_SIZE = '80mm';
const PRINT_ERROR_TEXT = 'The receipt could not be printed. Check the printer and try again.';

/**
 * A standalone HTML document with only the receipt: the same rendered receipt element and the app's own styles, so the
 * printed receipt is exactly the receipt shown on screen (never the whole app window).
 */
function receiptDocument(el: HTMLElement): string {
  const css: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    try { for (const rule of Array.from(sheet.cssRules)) css.push(rule.cssText); } catch { /* a style sheet we may not read: skipped */ }
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Receipt</title><style>${css.join('\n')}</style>`
    + '<style>@page { margin: 0; } html, body { margin: 0; padding: 0; background: #fff; }'
    + ' #thermal-receipt-printable { width: 100%; box-sizing: border-box; border: 0; border-radius: 0; box-shadow: none; }</style>'
    + `</head><body>${el.outerHTML}</body></html>`;
}

/**
 * Print the receipt without blocking the app window. Desktop app: the main process prints it in a hidden window
 * (IPC print:html) and answers with the outcome. Browser: a hidden frame with only the receipt.
 */
async function sendReceiptToPrinter(el: HTMLElement): Promise<{ ok: boolean; cancelled?: boolean }> {
  const html = receiptDocument(el);
  const printHtml = window.braintech?.print?.printHtml;
  if (printHtml) {
    const r = await printHtml({ html, pageSize: RECEIPT_PAGE_SIZE });
    if (r?.success) return { ok: true };
    return { ok: false, cancelled: r?.failureReason === 'cancelled' };
  }
  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;width:0;height:0;border:0;right:0;bottom:0;';
  document.body.appendChild(frame);
  try {
    await new Promise<void>((resolve) => { frame.onload = () => resolve(); frame.srcdoc = html; });
    frame.contentWindow?.print();
    return { ok: true };
  } finally {
    frame.remove();
  }
}

interface ThermalReceiptModalProps {
  sale: (SaleHeader & { items?: any[] }) | null;
  settings?: SystemSettings | null;
  autoPrint?: boolean;
  onClose: () => void;
}

export const ThermalReceiptModal: React.FC<ThermalReceiptModalProps> = ({ sale, settings, autoPrint, onClose }) => {
  // hooks first, always in the same order (the early return for "no sale" comes after them)
  const receiptRef = React.useRef<HTMLDivElement>(null);
  const printingRef = React.useRef(false); // one print job at a time: automatic and manual printing share it
  const mountedRef = React.useRef(true);
  const autoPrintedFor = React.useRef<unknown>(null); // the sale that was already printed automatically
  const [printing, setPrinting] = React.useState(false);
  const [printError, setPrintError] = React.useState<string | null>(null);

  React.useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const printReceipt = React.useCallback(async () => {
    const el = receiptRef.current;
    if (!el || printingRef.current) return; // a job is already running: never a second one
    printingRef.current = true;
    setPrinting(true);
    setPrintError(null);
    try {
      const r = await sendReceiptToPrinter(el);
      if (mountedRef.current && !r.ok && !r.cancelled) setPrintError(PRINT_ERROR_TEXT);
    } catch {
      if (mountedRef.current) setPrintError(PRINT_ERROR_TEXT);
    } finally {
      printingRef.current = false;
      if (mountedRef.current) setPrinting(false);
    }
  }, []);

  // Print on Save: exactly once per sale, shortly after the receipt is shown; cancelled if the receipt closes first
  const saleKey = sale ? (sale.id ?? sale.invoice_number) : null;
  React.useEffect(() => {
    if (!autoPrint || saleKey === null || autoPrintedFor.current === saleKey) return;
    const timer = setTimeout(() => {
      autoPrintedFor.current = saleKey;
      void printReceipt();
    }, 300);
    return () => clearTimeout(timer);
  }, [autoPrint, saleKey, printReceipt]);

  if (!sale) return null;

  const storeName = storeNameOf(settings);
  const storeUrduName = settings?.store_urdu_name || '';
  const address = settings?.address || '';
  const phone = settings?.phone || '';
  const ntn = settings?.ntn_number || '';
  const footerMsg = settings?.receipt_footer || 'Get well soon! Check expiry before use. Goods once sold are not returnable without bill.';

  const handlePrint = () => { void printReceipt(); };

  return (
    <div className="fixed inset-0 bg-slate-950/80 backdrop-blur-sm z-50 flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-slate-900 border border-slate-800 text-slate-100 rounded-2xl max-w-lg w-full p-6 shadow-2xl space-y-6">
        
        {/* Modal Header */}
        <div className="flex items-center justify-between pb-4 border-b border-slate-800">
          <div className="flex items-center space-x-2">
            <CheckCircle className="w-5 h-5 text-emerald-400" />
            <h2 className="text-lg font-bold text-white">Invoice / Thermal Receipt</h2>
          </div>
          <button 
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Printable Receipt Preview Container (58mm / 80mm Style) */}
        <div 
          id="thermal-receipt-printable" 
          ref={receiptRef}
          className="bg-white text-slate-900 p-6 rounded-xl font-mono text-xs space-y-4 shadow-inner border border-slate-200"
        >
          {/* Store Logo & Header */}
          <div className="text-center space-y-1 border-b pb-3 border-dashed border-slate-300">
            <div className="flex items-center justify-center space-x-1.5 text-slate-900 font-bold text-base">
              <Pill className="w-5 h-5 text-emerald-700" />
              <span>{storeName}</span>
            </div>
            <div className="text-sm font-sans text-emerald-800 font-bold tracking-wide">
              {storeUrduName}
            </div>
            {address && <div className="text-[10px] text-slate-600">{address}</div>}
            {phone && <div className="text-[10px] text-slate-600">Tel: {phone}</div>}
            {ntn && <div className="text-[10px] text-slate-500 font-semibold">{ntn}</div>}
          </div>

          {/* Invoice Meta */}
          <div className="grid grid-cols-2 gap-2 text-[10px] border-b pb-2 border-dashed border-slate-300">
            <div>
              <div><span className="font-bold">Invoice #:</span> {sale.invoice_number}</div>
              <div><span className="font-bold">Date:</span> {new Date(sale.sale_date).toLocaleString()}</div>
            </div>
            <div className="text-right">
              <div><span className="font-bold">Customer:</span> {sale.customer_name || 'Walk-in Cash Customer'}</div>
              {sale.customer_phone && <div><span className="font-bold">Phone:</span> {sale.customer_phone}</div>}
              <div><span className="font-bold">Cashier:</span> {settings?.cashier_name || sale.created_by_name || 'Pharmacist Admin'}</div>
            </div>
          </div>

          {/* Items Table */}
          <table className="w-full text-left text-[10px] border-b pb-2 border-dashed border-slate-300">
            <thead>
              <tr className="border-b border-slate-200 text-slate-700">
                <th className="py-1">Item</th>
                <th className="py-1 text-center">Batch</th>
                <th className="py-1 text-center">Qty</th>
                <th className="py-1 text-right">Price</th>
                <th className="py-1 text-right">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {sale.items && sale.items.map((item, idx) => (
                <tr key={idx}>
                  <td className="py-1 font-sans font-medium pr-1">
                    {item.product_name}
                  </td>
                  <td className="py-1 text-center text-[9px] text-slate-500" data-testid="receipt-batches">
                    {Array.isArray(item.batches) && item.batches.length > 0
                      ? item.batches.map((b: any, i: number) => (
                          <div key={i} className="whitespace-nowrap">{b.batch_number || '-'}{item.batches.length > 1 ? ` ×${b.quantity}` : ''}{b.expiry_date ? ` (exp ${b.expiry_date})` : ''}</div>
                        ))
                      : (item.batch_number || '-')}
                  </td>
                  <td className="py-1 text-center font-bold">{item.quantity} {item.unit}</td>
                  <td className="py-1 text-right">Rs. {item.sale_price}</td>
                  <td className="py-1 text-right font-bold">Rs. {item.subtotal}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Totals Breakdown */}
          {(() => {
            const totalAmt = Number(sale.total_amount || sale.grand_total || 0);
            const discountAmt = Number(sale.discount_amount || sale.discount || 0);
            const totalGst = Number(sale.total_gst || sale.tax_amount || 0);
            const grandTotal = Number(sale.grand_total || 0);
            const amountPaid = Number(sale.amount_paid || sale.paid_amount || 0);
            const amountDue = Number(sale.amount_due || sale.udhar_amount || 0);
            const newBalance = sale.new_balance !== undefined && sale.new_balance !== null ? Number(sale.new_balance) : undefined;

            return (
              <>
                <div className="space-y-1 text-[11px] border-b pb-3 border-dashed border-slate-300">
                  <div className="flex justify-between">
                    <span>Subtotal Amount:</span>
                    <span>Rs. {totalAmt.toFixed(2)}</span>
                  </div>
                  {discountAmt > 0 && (
                    <div className="flex justify-between text-rose-600 font-semibold">
                      <span>Discount Offered:</span>
                      <span>- Rs. {discountAmt.toFixed(2)}</span>
                    </div>
                  )}
                  {totalGst > 0 && (
                    <div className="flex justify-between text-slate-600">
                      <span>GST Tax Total:</span>
                      <span>+ Rs. {totalGst.toFixed(2)}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-bold text-sm text-slate-900 border-t pt-1 border-slate-300">
                    <span>Grand Total:</span>
                    <span>Rs. {grandTotal.toFixed(2)}</span>
                  </div>
                </div>

                {/* Payment Method & Udhar Balance Summary */}
                <div className="bg-slate-50 p-2.5 rounded-lg border border-slate-200 space-y-1 text-[10px]">
                  <div className="flex justify-between font-semibold">
                    <span>Payment Method:</span>
                    <span className="bg-slate-200 px-1.5 py-0.5 rounded uppercase">{sale.payment_method || 'CASH'}</span>
                  </div>
                  {/* Phase 7 Batch 2c: each payment taken at the sale (split payments), cash received and change */}
                  {Array.isArray((sale as any).payments) && (sale as any).payments.filter((p: any) => p.kind === 'SALE_TENDER' && p.direction === 'IN').length > 0 ? (
                    <div data-testid="receipt-payments" className="space-y-0.5">
                      {(sale as any).payments.filter((p: any) => p.kind === 'SALE_TENDER' && p.direction === 'IN').map((p: any) => (
                        <div key={p.id}>
                          <div className="flex justify-between"><span>{p.method === 'MOBILE_WALLET' ? (p.method_detail || 'Mobile Wallet') : p.method === 'BANK_TRANSFER' ? 'Bank Transfer' : p.method === 'CARD' ? 'Card' : 'Cash'}{p.reference ? ` (${p.reference})` : ''}:</span><span className="font-bold text-emerald-700">Rs. {Number(p.amount).toFixed(2)}</span></div>
                          {p.method === 'CASH' && p.cash_tendered !== null && p.cash_tendered !== undefined && (
                            <>
                              <div className="flex justify-between text-slate-600 pl-2"><span>Cash received:</span><span>Rs. {Number(p.cash_tendered).toFixed(2)}</span></div>
                              <div className="flex justify-between text-slate-600 pl-2"><span>Change:</span><span>Rs. {Number(p.change_given || 0).toFixed(2)}</span></div>
                            </>
                          )}
                        </div>
                      ))}
                      <div className="flex justify-between border-t pt-0.5 border-slate-200"><span>Total paid:</span><span className="font-bold text-emerald-700">Rs. {amountPaid.toFixed(2)}</span></div>
                    </div>
                  ) : (
                  <div className="flex justify-between">
                    <span>Amount Paid Now (نقد):</span>
                    <span className="font-bold text-emerald-700">Rs. {amountPaid.toFixed(2)}</span>
                  </div>
                  )}

                  {amountDue > 0 && (
                    <div className="flex justify-between text-rose-700 font-bold border-t pt-1 border-slate-200">
                      <span>Udhar Added (ادھار):</span>
                      <span>Rs. {amountDue.toFixed(2)}</span>
                    </div>
                  )}

                  {newBalance !== undefined && newBalance > 0 && (
                    <div className="flex justify-between font-bold text-slate-900 text-xs border-t pt-1 border-slate-300">
                      <span>Total Outstanding Udhar (کل ادھار):</span>
                      <span className="text-rose-700">Rs. {newBalance.toFixed(2)}</span>
                    </div>
                  )}
                </div>
              </>
            );
          })()}

          {/* Footer Note */}
          <div className="text-center text-[9px] text-slate-500 pt-2 space-y-1">
            <p className="font-sans italic">{footerMsg}</p>
            <p className="font-sans font-semibold text-emerald-800">شفا دینے والا اللہ ہے • Thank You For Buying!</p>
          </div>
        </div>

        {/* Modal Buttons */}
        <div className="flex items-center space-x-3 pt-2">
          <button
            onClick={handlePrint}
            disabled={printing}
            aria-busy={printing}
            className="flex-1 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 disabled:cursor-wait text-white font-bold py-2.5 px-4 rounded-xl flex items-center justify-center space-x-2 transition-colors shadow-lg shadow-emerald-950/40"
          >
            <Printer className="w-4 h-4" />
            <span>{printing ? 'Printing...' : 'Print Receipt'}</span>
          </button>

          <button
            onClick={onClose}
            className="bg-slate-800 hover:bg-slate-700 text-slate-300 font-semibold py-2.5 px-4 rounded-xl transition-colors border border-slate-700"
          >
            Close
          </button>
        </div>
        {printError && <p role="alert" className="text-xs text-rose-400 text-center">{printError}</p>}

      </div>
    </div>
  );
};
