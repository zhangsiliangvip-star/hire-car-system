import { buildDriverWagePrintHtml, type DriverWagePrintData } from "@/lib/driver-wage-print";

type DownloadDirectory = {
  getFileHandle(name: string, options?: { create: boolean }): Promise<{
    createWritable(): Promise<{
      write(data: Blob): Promise<void>;
      close(): Promise<void>;
      abort(): Promise<void>;
    }>;
  }>;
};

export function driverWagePdfFilename(driver: string, month: string) {
  return `${driver.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "") || "司机"}${month}.pdf`;
}

export function wagePdfPageBreaks(height: number, pageHeight: number, blocks: readonly { top: number; bottom: number }[]) {
  const breaks = [0];
  while (breaks[breaks.length - 1] < height) {
    const offset = breaks[breaks.length - 1];
    let end = Math.min(offset + pageHeight, height);
    if (end < height) {
      for (const block of blocks) {
        if (block.top > offset && block.top < end && block.bottom > end) end = block.top;
      }
    }
    breaks.push(end);
  }
  return breaks;
}

export async function renderDriverWagePdf(data: DriverWagePrintData) {
  return renderPaymentDocumentPdf(buildDriverWagePrintHtml(data));
}

export async function renderPaymentDocumentPdf(html: string, options: { minimumFinalPageSpaceMm?: number; topMarginMm?: number } = {}) {
  const topMarginMm = options.topMarginMm ?? 10;
  const minimumFinalPageSpaceMm = options.minimumFinalPageSpaceMm ?? 0;
  if (!Number.isFinite(topMarginMm) || topMarginMm < 0 || topMarginMm >= 287 ||
      !Number.isFinite(minimumFinalPageSpaceMm) || minimumFinalPageSpaceMm < 0 ||
      minimumFinalPageSpaceMm > 287 - topMarginMm) {
    throw new Error("PDF 留白尺寸无效。");
  }
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import("html2canvas"), import("jspdf")]);
  const frame = document.createElement("iframe");
  const metricsStyle = document.createElement("style");
  // html2canvas measures fonts in the host document; its probe must not inherit the app's CSS reset.
  const probe = 'body > div[style*="visibility: hidden"]:has(> img[src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"])';
  metricsStyle.textContent = `${probe} { line-height: normal; } ${probe} > img { display: inline; }`;
  frame.title = "工资单PDF生成";
  frame.style.cssText = "position:fixed;left:-10000px;top:0;width:800px;height:1120px;border:0";
  document.body.appendChild(frame);
  try {
    document.head.appendChild(metricsStyle);
    const doc = frame.contentDocument;
    if (!doc) throw new Error("无法创建工资单PDF页面。");
    doc.open();
    doc.write(html);
    doc.close();
    await doc.fonts.ready;
    const content = doc.querySelector<HTMLElement>(".content");
    const sheet = doc.querySelector<HTMLElement>(".sheet");
    if (!content || !sheet) throw new Error("工资单PDF模板载入失败。");
    sheet.style.height = "auto";
    sheet.style.overflow = "visible";
    const layout: { width: number; blocks: { top: number; bottom: number }[] } = { width: 0, blocks: [] };
    const canvas = await html2canvas(content, {
      scale: 2, backgroundColor: "#ffffff",
      onclone: (_document, clonedContent) => {
        const bounds = clonedContent.getBoundingClientRect();
        layout.width = bounds.width;
        layout.blocks = [...clonedContent.querySelectorAll("tr, h1, h2, p, header, .summary, .bank, .notes, .totals, footer")]
          .map(node => {
            const rect = node.getBoundingClientRect();
            return { top: rect.top - bounds.top, bottom: rect.bottom - bounds.top };
          });
      },
    });
    if (!layout.width) throw new Error("无法计算PDF页面布局。");
    const ratio = canvas.width / layout.width;
    const blocks = layout.blocks.map(block => ({
      top: Math.round(block.top * ratio), bottom: Math.round(block.bottom * ratio),
    }));
    const pdf = new jsPDF({ unit: "mm", format: "a4" });
    const pageHeightMm = 287 - topMarginMm;
    const breaks = wagePdfPageBreaks(canvas.height, Math.floor(canvas.width * pageHeightMm / 190), blocks);
    for (let index = 0; index < breaks.length - 1; index += 1) {
      if (index) pdf.addPage();
      const slice = document.createElement("canvas");
      slice.width = canvas.width;
      slice.height = breaks[index + 1] - breaks[index];
      const context = slice.getContext("2d");
      if (!context) throw new Error("无法生成工资单PDF图像。");
      context.drawImage(canvas, 0, breaks[index], slice.width, slice.height, 0, 0, slice.width, slice.height);
      pdf.addImage(slice.toDataURL("image/jpeg", 0.95), "JPEG", 10, topMarginMm, 190, slice.height * 190 / slice.width);
    }
    const finalSliceHeight = breaks[breaks.length - 1] - breaks[breaks.length - 2];
    if (minimumFinalPageSpaceMm > 0 && finalSliceHeight * 190 / canvas.width > pageHeightMm - minimumFinalPageSpaceMm) {
      pdf.addPage();
    }
    return pdf.output("blob");
  } finally {
    metricsStyle.remove();
    frame.remove();
  }
}

export async function downloadDriverWageBatch(data: readonly DriverWagePrintData[]) {
  const saved = await savePdfBatchToDirectory(data.map(item => ({
    name: driverWagePdfFilename(item.driver, item.month), label: item.driver, render: () => renderDriverWagePdf(item),
  })), "工资单");
  if (saved !== "cancelled") alert(`已将${data.length}份工资单保存到所选文件夹。`);
}

export async function savePdfBatchToDirectory(files: readonly {
  name: string; label: string; render: () => Promise<Blob>;
}[], documentName: string, onProgress: (completed: number, total: number) => void = () => {}): Promise<"saved" | "cancelled"> {
  const pickerWindow = window as Window & {
    showDirectoryPicker?: (options: { mode: "readwrite" }) => Promise<DownloadDirectory>;
  };
  if (!pickerWindow.showDirectoryPicker) throw new Error("该浏览器不支持选择下载文件夹，请使用桌面版Chrome或Edge。");
  const names = files.map(item => item.name);
  if (new Set(names.map(name => name.toLocaleLowerCase())).size !== names.length) {
    throw new Error(`司机姓名生成的文件名重复，请分别下载，避免覆盖${documentName}。`);
  }
  let directory: DownloadDirectory;
  try {
    directory = await pickerWindow.showDirectoryPicker({ mode: "readwrite" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return "cancelled";
    throw error;
  }
  const existing: string[] = [];
  for (const name of names) {
    try {
      await directory.getFileHandle(name);
      existing.push(name);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    }
  }
  if (existing.length && !confirm(`所选文件夹已有${existing.length}份同名${documentName}，是否覆盖？\n${existing.join("\n")}`)) return "cancelled";
  let saved = 0;
  for (const [index, item] of files.entries()) {
    try {
      const blob = await item.render();
      const file = await directory.getFileHandle(names[index], { create: true });
      const writable = await file.createWritable();
      try {
        await writable.write(blob);
        await writable.close();
      } catch (error) {
        await writable.abort();
        throw error;
      }
      saved += 1;
      onProgress(saved, files.length);
    } catch (error) {
      throw new Error(`已保存${saved}份；${item.label}${documentName}下载失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return "saved";
}
