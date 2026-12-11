import type { DriverPaymentSummary } from "@/lib/driver-payment";
import { saveBlob } from "@/lib/driver-payment-download";
import { splitVehicleOwner } from "@/lib/vehicle-compliance";

export async function buildDriverPaymentWorkbook(month: string, rows: readonly DriverPaymentSummary[]) {
  if (!/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error("支付月份无效。");
  if (!rows.length) throw new Error("請先勾选需要导出的支付记录。");
  const { default: ExcelJS } = await import("exceljs");
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Hire Car System";
  workbook.title = `${month} 支払管理`;
  const sheet = workbook.addWorksheet("支払管理", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.columns = [28, 16, 16, 16, 18, 18, 16, 18].map(width => ({ width }));
  sheet.addRow(["運転士姓名", "運転士立替", "超時工資", "奖励工資", "運転士比例工資", "運転士固定工資",
    "手動项目", "支付総額"]);
  for (const item of rows) {
    const owner = splitVehicleOwner(item.company);
    sheet.addRow([[item.driver, owner.company || "未设置会社", owner.office].filter(Boolean).join("\n"),
      item.advances, item.overtime, item.bonus, item.percentage, item.fixed, item.manual, item.total]);
  }
  sheet.eachRow((row, rowIndex) => {
    row.height = rowIndex === 1 ? 24 : 42;
    row.eachCell((cell, column) => {
      cell.font = { name: "Yu Gothic", bold: rowIndex === 1 || column === 8 };
      cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      cell.border = { bottom: { style: "thin", color: { argb: "FFCBD5E1" } } };
      if (rowIndex === 1) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF1F5F9" } };
      if (rowIndex > 1 && column > 1) cell.numFmt = '"¥"#,##0;[Red]-"¥"#,##0;"¥"0';
    });
  });
  return workbook;
}

export async function downloadDriverPaymentExcel(month: string, rows: readonly DriverPaymentSummary[]) {
  const workbook = await buildDriverPaymentWorkbook(month, rows);
  const buffer = await workbook.xlsx.writeBuffer();
  const bytes = new Uint8Array(buffer.byteLength);
  bytes.set(new Uint8Array(buffer));
  saveBlob(new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }),
    `${month}支払管理.xlsx`);
}
