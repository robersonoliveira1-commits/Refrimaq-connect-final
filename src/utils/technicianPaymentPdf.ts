import { jsPDF } from 'jspdf';
import { CompanyConfig } from '../lib/companyConfig';
import { formatBrl } from '../lib/formatters';
import { formatLocalDateBR } from '../lib/financeEngine';
import {
  TECH_PAYMENT_METHOD_LABELS,
  TECH_PERCENT_DEFAULT,
  WORKSHOP_PERCENT_DEFAULT,
  calculateTechnicianSplit,
  roundMoney,
} from '../lib/technicianPaymentsEngine';
import { TechnicianPayment, TechnicianPaymentItem } from '../lib/types';

export interface ReceiptPdfParams {
  payment: TechnicianPayment;
  technicianName: string;
  items: TechnicianPaymentItem[];
  company: CompanyConfig | null;
}

const loadImageAsDataUrl = (url: string): Promise<string | null> => {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0);
        resolve(canvas.toDataURL('image/png'));
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
};

export async function generateTechnicianPaymentReceiptPdf(
  params: ReceiptPdfParams
): Promise<{ blob: Blob; filename: string }> {
  const { payment, technicianName, items, company } = params;

  const pdf = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = pdf.internal.pageSize.getWidth();
  const pageHeight = pdf.internal.pageSize.getHeight();
  const marginX = 14;
  const contentWidth = pageWidth - marginX * 2;

  const darkSlate: [number, number, number] = [30, 41, 59];
  const mutedSlate: [number, number, number] = [100, 116, 139];
  const lightBg: [number, number, number] = [248, 250, 252];
  const borderGray: [number, number, number] = [226, 232, 240];
  const emerald: [number, number, number] = [5, 150, 105];

  // ── Header band ────────────────────────────────────────────────────────────
  pdf.setFillColor(...darkSlate);
  pdf.rect(0, 0, pageWidth, 32, 'F');

  const companyTitle = company?.company_name || 'Refrimaq Refrigeração';
  const companySub = [
    company?.cnpj ? `CNPJ: ${company.cnpj}` : '',
    company?.phone ? `Tel: ${company.phone}` : '',
  ]
    .filter(Boolean)
    .join('  |  ');

  pdf.setTextColor(255, 255, 255);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(15);
  pdf.text(companyTitle, marginX, 13);

  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(9);
  if (companySub) {
    pdf.text(companySub, marginX, 19);
  }
  if (company?.address) {
    pdf.text(company.address.slice(0, 85), marginX, 24.5);
  }

  if (company?.logo_url) {
    const logoData = await loadImageAsDataUrl(company.logo_url);
    if (logoData) {
      try {
        pdf.addImage(logoData, 'PNG', pageWidth - marginX - 28, 5, 28, 22);
      } catch {
        // Ignore logo rendering error
      }
    }
  }

  // ── Title ──────────────────────────────────────────────────────────────────
  let y = 42;
  pdf.setTextColor(...darkSlate);
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(14);
  pdf.text('RECIBO DE PAGAMENTO — MÃO DE OBRA', marginX, y);

  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(8.5);
  pdf.setTextColor(...mutedSlate);
  pdf.text(`Ref.: ${payment.id.slice(0, 8).toUpperCase()}`, pageWidth - marginX, y, {
    align: 'right',
  });

  y += 5;
  pdf.setDrawColor(...borderGray);
  pdf.line(marginX, y, pageWidth - marginX, y);
  y += 7;

  // ── Info Grid ──────────────────────────────────────────────────────────────
  const methodLabel = payment.payment_method
    ? TECH_PAYMENT_METHOD_LABELS[payment.payment_method] || payment.payment_method
    : 'Não informada';
  const periodLabel = `${formatLocalDateBR(payment.period_start)} a ${formatLocalDateBR(payment.period_end)}`;
  const paidDateLabel = payment.paid_at ? formatLocalDateBR(payment.paid_at) : 'Pendente';

  pdf.setFillColor(...lightBg);
  pdf.roundedRect(marginX, y - 3, contentWidth, 24, 2, 2, 'F');
  pdf.setDrawColor(...borderGray);
  pdf.roundedRect(marginX, y - 3, contentWidth, 24, 2, 2, 'S');

  pdf.setFontSize(9.5);
  pdf.setTextColor(...mutedSlate);
  pdf.setFont('helvetica', 'bold');
  pdf.text('Técnico Beneficiário:', marginX + 4, y + 3);
  pdf.text('Período de Competência:', marginX + 4, y + 10);
  pdf.text('Forma de Pagamento:', pageWidth / 2 + 4, y + 3);
  pdf.text('Data do Pagamento:', pageWidth / 2 + 4, y + 10);

  pdf.setTextColor(...darkSlate);
  pdf.setFont('helvetica', 'normal');
  pdf.text(technicianName, marginX + 43, y + 3);
  pdf.text(periodLabel, marginX + 47, y + 10);
  pdf.text(methodLabel, pageWidth / 2 + 42, y + 3);
  pdf.text(paidDateLabel, pageWidth / 2 + 42, y + 10);

  if (payment.notes) {
    pdf.setTextColor(...mutedSlate);
    pdf.setFont('helvetica', 'bold');
    pdf.text('Obs.:', marginX + 4, y + 17);
    pdf.setTextColor(...darkSlate);
    pdf.setFont('helvetica', 'normal');
    pdf.text(payment.notes.slice(0, 95), marginX + 16, y + 17);
  }

  y += 28;

  // ── Items Table ────────────────────────────────────────────────────────────
  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(10.5);
  pdf.setTextColor(...darkSlate);
  pdf.text('Composição das Ordens de Serviço / Lançamentos', marginX, y);
  y += 5;

  const drawTableHeader = (currY: number) => {
    pdf.setFillColor(...darkSlate);
    pdf.rect(marginX, currY, contentWidth, 7.5, 'F');
    pdf.setTextColor(255, 255, 255);
    pdf.setFont('helvetica', 'bold');
    pdf.setFontSize(8.5);
    pdf.text('OS / Origem', marginX + 3, currY + 5);
    pdf.text('Cliente / Descrição', marginX + 34, currY + 5);
    pdf.text('Pgto OS', marginX + 128, currY + 5);
    pdf.text('Mão de Obra', pageWidth - marginX - 3, currY + 5, { align: 'right' });
    return currY + 7.5;
  };

  y = drawTableHeader(y);

  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(8.5);

  items.forEach((item, index) => {
    if (y > pageHeight - 68) {
      pdf.addPage();
      y = 18;
      y = drawTableHeader(y);
      pdf.setFont('helvetica', 'normal');
      pdf.setFontSize(8.5);
    }

    if (index % 2 === 1) {
      pdf.setFillColor(...lightBg);
      pdf.rect(marginX, y, contentWidth, 7, 'F');
    }

    const osLabel = item.service_orders?.order_number
      ? `OS #${String(item.service_orders.order_number).padStart(4, '0')}`
      : 'Manual';
    const descText = item.service_orders?.customers?.name
      ? item.service_orders.customers.name
      : item.description || 'Lançamento manual';
    const osPaidDate = item.service_orders?.paid_at
      ? formatLocalDateBR(item.service_orders.paid_at)
      : '—';

    pdf.setTextColor(...darkSlate);
    pdf.text(osLabel, marginX + 3, y + 4.8);
    pdf.text(descText.slice(0, 48), marginX + 34, y + 4.8);
    pdf.setTextColor(...mutedSlate);
    pdf.text(osPaidDate, marginX + 128, y + 4.8);
    pdf.setTextColor(...darkSlate);
    pdf.text(formatBrl(Number(item.labor_cost_snapshot || 0)), pageWidth - marginX - 3, y + 4.8, {
      align: 'right',
    });

    pdf.setDrawColor(...borderGray);
    pdf.line(marginX, y + 7, pageWidth - marginX, y + 7);
    y += 7;
  });

  // ── Totals Summary Box ─────────────────────────────────────────────────────
  if (y > pageHeight - 75) {
    pdf.addPage();
    y = 20;
  }

  y += 6;
  const split = calculateTechnicianSplit(
    Number(payment.labor_total ?? 0),
    Number(payment.tech_percent ?? TECH_PERCENT_DEFAULT),
    payment.workshop_percent != null ? Number(payment.workshop_percent) : undefined
  );
  const actualAmountDue =
    payment.amount_due != null ? roundMoney(Number(payment.amount_due)) : split.amountDue;
  const actualWorkshopShare = roundMoney(Math.max(0, split.laborTotal - actualAmountDue));
  const actualTechPercent = Number(payment.tech_percent ?? TECH_PERCENT_DEFAULT);
  const actualWorkshopPercent = Number(
    payment.workshop_percent ?? Math.max(0, roundMoney(100 - actualTechPercent)) ?? WORKSHOP_PERCENT_DEFAULT
  );

  pdf.setFillColor(...lightBg);
  pdf.roundedRect(marginX, y, contentWidth, 24, 2, 2, 'F');
  pdf.setDrawColor(...borderGray);
  pdf.roundedRect(marginX, y, contentWidth, 24, 2, 2, 'S');

  pdf.setFontSize(9.5);
  pdf.setTextColor(...mutedSlate);
  pdf.setFont('helvetica', 'normal');
  pdf.text('Total de Mão de Obra (100%):', marginX + 4, y + 7);
  pdf.text(`Parte Oficina (${actualWorkshopPercent}% — informativo):`, marginX + 4, y + 13.5);

  pdf.setTextColor(...darkSlate);
  pdf.setFont('helvetica', 'bold');
  pdf.text(formatBrl(split.laborTotal), pageWidth - marginX - 4, y + 7, { align: 'right' });
  pdf.setFont('helvetica', 'normal');
  pdf.text(formatBrl(actualWorkshopShare), pageWidth - marginX - 4, y + 13.5, { align: 'right' });

  pdf.setDrawColor(...borderGray);
  pdf.line(marginX + 4, y + 16.5, pageWidth - marginX - 4, y + 16.5);

  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(11);
  pdf.setTextColor(...emerald);
  pdf.text(`VALOR PAGO AO TÉCNICO (${actualTechPercent}%):`, marginX + 4, y + 21.8);
  pdf.text(formatBrl(actualAmountDue), pageWidth - marginX - 4, y + 21.8, {
    align: 'right',
  });

  // ── Quitação & Signature Area ──────────────────────────────────────────────
  y += 32;
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(9);
  pdf.setTextColor(...darkSlate);

  const quitacao =
    `Declaro, para os devidos fins, que recebi de ${companyTitle} a importância líquida de ` +
    `${formatBrl(actualAmountDue)} referente aos ${actualTechPercent}% de mão de obra ` +
    `das Ordens de Serviço e lançamentos listados acima (${periodLabel}), dando plena e geral quitação ` +
    `quanto aos valores discriminados neste recibo.`;

  const quitacaoLines = pdf.splitTextToSize(quitacao, contentWidth);
  pdf.text(quitacaoLines, marginX, y);
  y += quitacaoLines.length * 4.8 + 18;

  // Signature line
  const sigLineWidth = 86;
  const sigStartX = (pageWidth - sigLineWidth) / 2;
  pdf.setDrawColor(...darkSlate);
  pdf.line(sigStartX, y, sigStartX + sigLineWidth, y);

  pdf.setFont('helvetica', 'bold');
  pdf.setFontSize(9.5);
  pdf.text(technicianName, pageWidth / 2, y + 5, { align: 'center' });

  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(8.5);
  pdf.setTextColor(...mutedSlate);
  const sigFooter = payment.signed_at
    ? `Recibo assinado registrado em ${new Date(payment.signed_at).toLocaleString('pt-BR')}`
    : 'Assinatura do Técnico   |   Data: ____/____/________';
  pdf.text(sigFooter, pageWidth / 2, y + 10, { align: 'center' });

  // Footer
  pdf.setFontSize(7.5);
  pdf.setTextColor(...mutedSlate);
  const footerText =
    company?.pdf_footer || `${companyTitle} — Recibo gerado pelo Refrimaq Connect em ${new Date().toLocaleDateString('pt-BR')}`;
  pdf.text(footerText, pageWidth / 2, pageHeight - 8, { align: 'center' });

  const safeTech = technicianName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
  const filename = `Recibo_Tecnico_${safeTech || 'Tecnico'}_${payment.period_start}.pdf`;
  const blob = pdf.output('blob');

  return { blob, filename };
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
