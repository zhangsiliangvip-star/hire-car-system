import { z } from "zod";
import { driverBankSchema } from "@/lib/driver-bank";
import { driverPostalCodeSchema, splitDriverAddress } from "@/lib/driver-address";
import type { Database } from "@/lib/supabase/database.types";
import { getAuthenticatedProfile } from "@/lib/supabase/authorization";
import type {
  Company,
  AccountProfile,
  BalanceExpenseItem,
  DriverWageItem,
  Driver,
  Order,
  OrderFinance,
  OrderSource,
  Region,
  OrderFinanceByDate,
  Vehicle,
  VehicleMonthlyFinance,
} from "@/lib/domain";
import { jsonResponse } from "@/lib/api-response";
import { readAllPages } from "@/lib/supabase/pagination";
import { verifyDeletePassword } from "@/lib/delete-password";
import { isCompanySealDataUrl, MAX_SEAL_DATA_LENGTH } from "@/lib/company-seal";
import { toLastOperation, type LastOperation } from "@/lib/audit";
import { hasValidDriverPayment } from "@/lib/reservation-driver-payment";
import { createAdminClient } from "@/lib/supabase/admin";
import { canManageBusiness, canManageCompanyFinances, canViewAllRegions, canViewCompanyFinances } from "@/lib/account-access";

const idSchema = z.string().uuid();
const dateSchema = z.iso.date();
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const orderFinanceSchema = z.object({
  driver: z.string().max(200).default(""),
  driverPaymentType: z.enum(["wage", "company_advance"]).optional(),
  vehicle: z.string().max(200).default(""),
  vehiclePlate: z.string().max(100).default(""),
  vehicleOverride: z.boolean().optional(),
  tripSummary: z.string().max(1000).default(""),
  dailyFare: z.number().int().min(0).max(99_999_999_999_999).default(0),
  etcCompanyReport: z.number().int().min(0).max(99_999_999_999_999).default(0),
  etcTripReport: z.number().int().min(0).max(99_999_999_999_999).default(0),
  fuelCost: z.number().int().min(0).max(99_999_999_999_999).default(0),
  fuelConsumption: z.number().min(0).max(99_999_999.99)
    .refine((value) => Number(value.toFixed(2)) === value)
    .default(0),
  driverAdvanceCompanyReport: z.number().int().min(0).max(99_999_999_999_999).default(0),
  driverAdvanceTripReport: z.number().int().min(0).max(99_999_999_999_999).default(0),
  companyAdvanceCompanyReport: z.number().int().min(0).max(99_999_999_999_999).default(0),
  externalDriverFee: z.number().int().min(0).max(99_999_999_999_999).optional(),
  companyAdvancePaymentMethod: z.enum(["", "paypay", "微信", "支付宝", "口座"]).default(""),
  companyAdvancePaymentStatus: z.enum(["", "已完成", "未完成"]).default(""),
  companyAdvancePaymentNote: z.string().max(1000).default(""),
  companyAdvanceTripReport: z.number().int().min(0).max(99_999_999_999_999).default(0),
  driverOvertimeHours: z.number().min(0).max(99_999_999.99)
    .refine((value) => Number(value.toFixed(2)) === value)
    .default(0),
  driverOvertimeRate: z.number().int().min(0).max(99_999_999_999_999).default(0),
  driverOvertimeFee: z.number().int().min(0).max(99_999_999_999_999).default(0),
  overtimeRequestAmount: z.number().int().min(0).max(99_999_999_999_999).optional(),
  overtimeRequestRate: z.number().int().min(0).max(99_999_999_999_999).optional(),
  driverWageMode: z.enum(["fixed", "percentage"]).default("fixed"),
  driverWagePercentage: z.union([z.literal(50), z.literal(60), z.literal(70)]).default(50),
  driverWage: z.number().int().min(0).max(99_999_999_999_999).default(0),
  driverBonusWage: z.number().int().min(0).max(99_999_999_999_999).default(0),
}).strict().refine(hasValidDriverPayment, {
  message: "Driver wages and external-driver payments must be mutually exclusive.",
}).refine((finance) => {
  if (finance.driverOvertimeRate === 0) {
    return true;
  }
  const overtimeFee = Math.round(finance.driverOvertimeHours * finance.driverOvertimeRate);
  return Number.isSafeInteger(overtimeFee) &&
    overtimeFee <= 99_999_999_999_999 &&
    finance.driverOvertimeFee === overtimeFee;
}, {
  message: "Driver overtime fee must equal overtime hours multiplied by the hourly rate.",
}).refine((finance) => {
  if (finance.overtimeRequestRate === undefined) return true;
  const request = Math.round(finance.driverOvertimeHours * finance.overtimeRequestRate);
  return Number.isSafeInteger(request) &&
    request <= 99_999_999_999_999 &&
    finance.overtimeRequestAmount === request;
}, {
  message: "Overtime request must equal overtime hours multiplied by the trip-report hourly rate.",
});
const financeByDateSchema = z.record(dateSchema, orderFinanceSchema)
  .refine((entries) => Object.keys(entries).length <= 3660);
const orderSchema = z.object({
  id: idSchema,
  regionId: idSchema,
  importBatchId: idSchema.nullish(),
  importBatchIndex: z.number().int().min(0).max(499).nullish(),
  splitGroupId: idSchema.nullish(),
  vehicle: z.string().max(200),
  vehiclePlate: z.string().max(100).default(""),
  date: dateSchema,
  endDate: dateSchema,
  offDates: z.array(dateSchema).max(366),
  customer: z.string().max(500),
  phone: z.string().max(100),
  pickup: z.string().max(500),
  destination: z.string().max(500),
  flightNumber: z.string().trim().max(10).regex(/^[A-Za-z0-9]*$/)
    .transform((value) => value.toUpperCase()).default(""),
  time: z.string().max(20),
  status: z.enum(["仮予約", "予約確定", "運行中", "完了", "キャンセル"]),
  notes: z.string().max(5000),
  driver: z.string().max(200),
  orderSource: z.string().max(200),
  company: z.string().max(200),
  salesRep: z.string().max(200),
  orderPrice: z.number().int().min(0).max(99_999_999_999_999).default(0),
  accountingStatus: z.enum(["完成核算", "未完成"]).default("未完成"),
  invoiceStatus: z.enum(["未完成", "已完成"]),
  invoiceSentDate: z.union([dateSchema, z.literal("")]),
  depositMethod: z.enum(["", "口座入金", "现金入金", "現金入金"]).default(""),
  depositDate: z.union([dateSchema, z.literal("")]).default(""),
  accountingAssignee: z.string().max(200).default(""),
  financeNote: z.string().max(5000).default(""),
  financeByDate: financeByDateSchema.default({}),
}).strict().refine(
  (order) => Boolean(order.importBatchId) === (order.importBatchIndex != null),
  { message: "Import batch ID and index must be provided together." },
);
const driverSchema = z.object({
  id: idSchema,
  regionId: idSchema,
  name: z.string().min(1).max(200),
  reading: z.string().max(200).default(""),
  address: z.string().trim().max(1000).default(""),
  postalCode: driverPostalCodeSchema,
  companyName: z.string().trim().max(200).default(""),
  phone: z.string().max(100),
  wechat: z.string().max(200),
  whatsapp: z.string().max(200),
  licenseExpiry: z.union([dateSchema, z.literal("")]),
  employmentStatus: z.enum(["在職", "休暇", "離職"]).default("在職"),
  employmentType: z.enum(["常勤", "非常勤"]).default("常勤"),
  personalSlogan: z.string().max(100).default(""),
  ...driverBankSchema.shape,
}).strict();
const vehicleSchema = z.object({
  id: idSchema,
  regionId: idSchema,
  name: z.string().min(1).max(200),
  plate: z.string().max(100),
  defaultParkingFee: z.number().int().min(0).max(99_999_999_999_999),
  defaultInsuranceFee: z.number().int().min(0).max(99_999_999_999_999),
  ownerCompany: z.string().max(200),
  seats: z.string().max(20),
  fuelType: z.string().max(100),
  inspectionExpiry: z.union([dateSchema, z.literal("")]),
  liabilityExpiry: z.union([dateSchema, z.literal("")]),
  notes: z.string().max(5000),
  status: z.enum(["运营中", "停运中"]),
  calendarOrder: z.number().int().min(0).max(1_000_000).nullable().default(null),
  showInCalendar: z.boolean().default(true),
}).strict();
const vehicleMonthlyFinanceSchema = z.object({
  id: idSchema,
  regionId: idSchema,
  vehicleId: idSchema,
  month: monthSchema,
  parkingFee: z.number().int().min(0).max(99_999_999_999_999),
  insuranceFee: z.number().int().min(0).max(99_999_999_999_999),
  inspectionFee: z.number().int().min(0).max(99_999_999_999_999),
  repairFee: z.number().int().min(0).max(99_999_999_999_999),
  supplies: z.array(z.object({
    description: z.string().min(1).max(300),
    amount: z.number().int().min(0).max(99_999_999_999_999),
  }).strict()).max(100),
  startOdometer: z.number().int().min(0).max(99_999_999_999).nullable(),
  endOdometer: z.number().int().min(0).max(99_999_999_999).nullable(),
}).strict().refine(
  (record) =>
    record.startOdometer === null ||
    record.endOdometer === null ||
    record.endOdometer >= record.startOdometer,
  { message: "End odometer cannot be less than start odometer." },
);
const balanceExpenseItemSchema = z.object({
  id: idSchema,
  kind: z.enum(["expense", "income"]).default("expense"),
  regionId: idSchema,
  companyName: z.string().max(200),
  name: z.string().min(1).max(200),
  monthlyAmounts: z.record(
    monthSchema,
    z.number().int().min(0).max(99_999_999_999_999),
  ),
}).strict();
const driverWageItemSchema = z.object({
  id: idSchema,
  regionId: idSchema,
  month: monthSchema,
  driver: z.string().min(1).max(200),
  companyName: z.string().max(200),
  name: z.string().min(1).max(200),
  amount: z.number().int().min(-99_999_999_999_999).max(99_999_999_999_999),
}).strict();
const orderSourceSchema = z.object({
  id: idSchema,
  regionId: idSchema,
  companyName: z.string().min(1).max(200),
  shortName: z.string().max(50).optional(),
  contactName: z.string().max(200),
  contactInfo: z.string().max(500),
  address: z.string().max(500),
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
}).strict();
const companySchema = z.object({
  id: idSchema,
  regionId: idSchema,
  name: z.string().min(1).max(200),
  operationsManager: z.string().max(200),
  maintenanceManager: z.string().max(200),
  phone: z.string().max(100),
  rollCallAddress: z.string().max(500),
  garageAddress: z.string().max(500),
  bankAccount: z.string().max(1000),
  taxRegistrationNumber: z.string().regex(/^(?:T[0-9]{13})?$/, "T番号须为 T 加13位数字"),
  sealImage: z.string().max(MAX_SEAL_DATA_LENGTH).refine(isCompanySealDataUrl, "印章须为512像素以内的有效PNG图片"),
}).strict();
const mutationSchema = z.discriminatedUnion("collection", [
  z.object({
    collection: z.literal("orders"),
    upsert: z.array(orderSchema).max(500),
    protectDateRange: z.boolean().optional(),
    rangeConfirmation: z.object({ orderId: idSchema, token: z.string().regex(/^[a-f0-9]{32}$/) }).strict().optional(),
    expectedVersions: z.array(z.object({
      id: idSchema,
      exists: z.boolean(),
      version: z.object({
        actorId: idSchema.nullable(),
        actorName: z.string(),
        at: z.string(),
      }).strict().nullable(),
    }).strict()).max(500),
    deleteIds: z.array(idSchema).max(500),
    deletePassword: z.string().max(1024),
  }).strict().refine(value =>
    value.expectedVersions.length === value.upsert.length &&
    new Set(value.expectedVersions.map(item => item.id)).size === value.upsert.length &&
    value.upsert.every(item => value.expectedVersions.some(version => version.id === item.id)) &&
    (!value.rangeConfirmation || (value.protectDateRange === true && value.upsert.length === 1 &&
      value.deleteIds.length === 0 && value.upsert[0].id === value.rangeConfirmation.orderId &&
      value.expectedVersions[0]?.exists === true))),
  z.object({
    collection: z.literal("drivers"),
    upsert: z.array(driverSchema).max(500),
    deleteIds: z.array(idSchema).max(500),
    deletePassword: z.string().max(1024),
  }).strict(),
  z.object({
    collection: z.literal("vehicles"),
    upsert: z.array(vehicleSchema).max(500),
    deleteIds: z.array(idSchema).max(500),
    deletePassword: z.string().max(1024),
  }).strict(),
  z.object({
    collection: z.literal("vehicleMonthlyFinances"),
    upsert: z.array(vehicleMonthlyFinanceSchema).max(500),
    deleteIds: z.array(idSchema).max(500),
    deletePassword: z.string().max(1024),
  }).strict(),
  z.object({
    collection: z.literal("balanceExpenseItems"),
    upsert: z.array(balanceExpenseItemSchema).max(500),
    deleteIds: z.array(idSchema).max(500),
    deletePassword: z.string().max(1024),
  }).strict(),
  z.object({
    collection: z.literal("driverWageItems"),
    upsert: z.array(driverWageItemSchema).max(500),
    deleteIds: z.array(idSchema).max(500),
    deletePassword: z.string().max(1024),
  }).strict(),
  z.object({
    collection: z.literal("orderSources"),
    upsert: z.array(orderSourceSchema).max(500),
    deleteIds: z.array(idSchema).max(500),
    deletePassword: z.string().max(1024),
  }).strict(),
  z.object({
    collection: z.literal("companies"),
    upsert: z.array(companySchema).max(500),
    deleteIds: z.array(idSchema).max(500),
    deletePassword: z.string().max(1024),
  }).strict(),
]);

function toFinanceAmount(value: unknown) {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0
    ? value
    : 0;
}

function toOrderFinance(value: unknown): OrderFinance {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {
      driver: "",
      vehicle: "",
      vehiclePlate: "",
      tripSummary: "",
      dailyFare: 0,
      etcCompanyReport: 0,
      etcTripReport: 0,
      fuelCost: 0,
      fuelConsumption: 0,
      driverAdvanceCompanyReport: 0,
      driverAdvanceTripReport: 0,
      companyAdvanceCompanyReport: 0,
      externalDriverFee: 0,
      companyAdvancePaymentMethod: "",
      companyAdvancePaymentStatus: "",
      companyAdvancePaymentNote: "",
      companyAdvanceTripReport: 0,
      driverOvertimeHours: 0,
      driverOvertimeRate: 0,
      driverOvertimeFee: 0,
      driverWageMode: "fixed",
      driverWagePercentage: 50,
      driverWage: 0,
      driverBonusWage: 0,
    };
  }

  const entry = value as Partial<OrderFinance>;
  const fuelConsumption = entry.fuelConsumption;
  const legacyExternalDriverFee = entry.driverPaymentType === "company_advance" &&
    entry.externalDriverFee === undefined;
  return {
    driver: typeof entry.driver === "string" ? entry.driver.slice(0, 200) : "",
    ...(entry.driverPaymentType === "wage" || entry.driverPaymentType === "company_advance"
      ? { driverPaymentType: entry.driverPaymentType } : {}),
    vehicle: typeof entry.vehicle === "string" ? entry.vehicle.slice(0, 200) : "",
    vehiclePlate: typeof entry.vehiclePlate === "string" ? entry.vehiclePlate.slice(0, 100) : "",
    ...(typeof entry.vehicleOverride === "boolean" ? { vehicleOverride: entry.vehicleOverride } : {}),
    tripSummary: typeof entry.tripSummary === "string" ? entry.tripSummary.slice(0, 1000) : "",
    dailyFare: toFinanceAmount(entry.dailyFare),
    etcCompanyReport: toFinanceAmount(entry.etcCompanyReport),
    etcTripReport: toFinanceAmount(entry.etcTripReport),
    fuelCost: toFinanceAmount(entry.fuelCost),
    fuelConsumption:
      typeof fuelConsumption === "number" &&
      Number.isFinite(fuelConsumption) &&
      fuelConsumption >= 0 &&
      fuelConsumption <= 99_999_999.99
        ? Math.round(fuelConsumption * 100) / 100
        : 0,
    driverAdvanceCompanyReport: toFinanceAmount(entry.driverAdvanceCompanyReport),
    driverAdvanceTripReport: toFinanceAmount(entry.driverAdvanceTripReport),
    companyAdvanceCompanyReport: legacyExternalDriverFee
      ? 0 : toFinanceAmount(entry.companyAdvanceCompanyReport),
    externalDriverFee: toFinanceAmount(legacyExternalDriverFee
      ? entry.companyAdvanceCompanyReport : entry.externalDriverFee),
    companyAdvancePaymentMethod:
      entry.companyAdvancePaymentMethod === "paypay" ||
      entry.companyAdvancePaymentMethod === "微信" ||
      entry.companyAdvancePaymentMethod === "支付宝" ||
      entry.companyAdvancePaymentMethod === "口座"
        ? entry.companyAdvancePaymentMethod
        : "",
    companyAdvancePaymentStatus:
      entry.companyAdvancePaymentStatus === "已完成" || entry.companyAdvancePaymentStatus === "未完成"
        ? entry.companyAdvancePaymentStatus : "",
    companyAdvancePaymentNote: typeof entry.companyAdvancePaymentNote === "string"
      ? entry.companyAdvancePaymentNote.slice(0, 1000) : "",
    companyAdvanceTripReport: toFinanceAmount(entry.companyAdvanceTripReport),
    driverOvertimeHours:
      typeof entry.driverOvertimeHours === "number" &&
      Number.isFinite(entry.driverOvertimeHours) &&
      entry.driverOvertimeHours >= 0 &&
      entry.driverOvertimeHours <= 99_999_999.99
        ? Math.round(entry.driverOvertimeHours * 100) / 100
        : 0,
    driverOvertimeRate: toFinanceAmount(entry.driverOvertimeRate),
    driverOvertimeFee: toFinanceAmount(entry.driverOvertimeFee),
    ...(entry.overtimeRequestAmount === undefined
      ? {}
      : { overtimeRequestAmount: toFinanceAmount(entry.overtimeRequestAmount) }),
    ...(entry.overtimeRequestRate === undefined
      ? {}
      : { overtimeRequestRate: toFinanceAmount(entry.overtimeRequestRate) }),
    driverWageMode: entry.driverWageMode === "percentage" ? "percentage" : "fixed",
    driverWagePercentage:
      entry.driverWagePercentage === 60 || entry.driverWagePercentage === 70
        ? entry.driverWagePercentage
        : 50,
    driverWage: toFinanceAmount(entry.driverWage),
    driverBonusWage: toFinanceAmount(entry.driverBonusWage),
  };
}

function toFinanceByDate(value: unknown): OrderFinanceByDate {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([date]) => dateSchema.safeParse(date).success)
      .map(([date, entry]) => [date, toOrderFinance(entry)]),
  );
}

/**
 * Orders saved before per-day fares existed kept the whole price on the first service day;
 * expose that same amount as the first day's fare so totals stay unchanged.
 */
function withLegacyDailyFare(
  financeByDate: OrderFinanceByDate,
  startDate: string,
  orderPrice: number,
): OrderFinanceByDate {
  const firstDay = financeByDate[startDate];
  if (
    orderPrice <= 0 ||
    !firstDay ||
    Object.values(financeByDate).some((finance) => finance.dailyFare > 0)
  ) {
    return financeByDate;
  }
  return { ...financeByDate, [startDate]: { ...firstDay, dailyFare: orderPrice } };
}

function toOrder(row: Database["public"]["Tables"]["orders"]["Row"]): Order {
  const orderPrice = toFinanceAmount(row.order_price);
  return {
    lastOperation: toLastOperation(row.last_operation),
    id: row.id,
    regionId: row.region_id,
    importBatchId: row.import_batch_id ?? null,
    importBatchIndex: row.import_batch_index ?? null,
    splitGroupId: row.split_group_id ?? null,
    vehicle: row.vehicle,
    vehiclePlate: row.vehicle_plate ?? "",
    date: row.date,
    endDate: row.end_date,
    offDates: row.off_dates,
    customer: row.customer,
    phone: row.phone,
    pickup: row.pickup,
    destination: row.destination,
    flightNumber: row.flight_number,
    time: row.time,
    status: row.status,
    notes: row.notes,
    driver: row.driver,
    orderSource: row.order_source,
    company: row.company,
    salesRep: row.sales_rep,
    orderPrice,
    accountingStatus: row.accounting_status,
    invoiceStatus: row.invoice_status,
    invoiceSentDate: row.invoice_sent_date || "",
    depositMethod: row.deposit_method,
    depositDate: row.deposit_date || "",
    accountingAssignee: row.accounting_assignee,
    financeNote: row.finance_note,
    financeByDate: withLegacyDailyFare(toFinanceByDate(row.finance_by_date), row.date, orderPrice),
  };
}

function toDriver(row: Database["public"]["Tables"]["drivers"]["Row"]): Driver {
  return {
    lastOperation: toLastOperation(row.last_operation),
    id: row.id,
    regionId: row.region_id,
    name: row.name,
    reading: row.reading ?? "",
    ...splitDriverAddress(row.address ?? "", row.postal_code ?? ""),
    companyName: row.company_name ?? "",
    phone: row.phone,
    wechat: row.wechat,
    whatsapp: row.whatsapp,
    licenseExpiry: row.license_expiry || "",
    employmentStatus: row.employment_status ?? "在職",
    employmentType: row.employment_type ?? "常勤",
    personalSlogan: row.personal_slogan ?? "",
    bankName: row.bank_name,
    bankBranch: row.bank_branch,
    bankAccountType: row.bank_account_type,
    bankAccountNumber: row.bank_account_number,
    bankAccountHolder: row.bank_account_holder,
  };
}

function toVehicle(row: Database["public"]["Tables"]["vehicles"]["Row"]): Vehicle {
  return {
    lastOperation: toLastOperation(row.last_operation),
    id: row.id,
    regionId: row.region_id,
    name: row.name,
    plate: row.plate,
    defaultParkingFee: row.default_parking_fee ?? 0,
    defaultInsuranceFee: row.default_insurance_fee ?? 0,
    ownerCompany: row.owner_company,
    seats: row.seats,
    fuelType: row.fuel_type,
    inspectionExpiry: row.inspection_expiry || "",
    liabilityExpiry: row.liability_expiry || "",
    notes: row.notes,
    status: row.status,
    calendarOrder: row.calendar_order ?? null,
    showInCalendar: row.show_in_calendar ?? true,
  };
}

function toVehicleMonthlyFinance(
  row: Database["public"]["Tables"]["vehicle_monthly_finances"]["Row"],
): VehicleMonthlyFinance {
  return {
    lastOperation: toLastOperation(row.last_operation),
    id: row.id,
    regionId: row.region_id,
    vehicleId: row.vehicle_id,
    month: row.month,
    parkingFee: row.parking_fee,
    insuranceFee: row.insurance_fee,
    inspectionFee: row.inspection_fee,
    repairFee: row.repair_fee,
    supplies: row.supplies,
    startOdometer: row.start_odometer,
    endOdometer: row.end_odometer,
  };
}

function toBalanceExpenseItem(
  row: Database["public"]["Tables"]["balance_expense_items"]["Row"],
): BalanceExpenseItem {
  if (row.kind !== "expense" && row.kind !== "income") {
    throw new Error("Balance income migration is required or item kind is invalid.");
  }
  return {
    kind: row.kind,
    lastOperation: toLastOperation(row.last_operation),
    id: row.id,
    regionId: row.region_id,
    companyName: row.company_name,
    name: row.name,
    monthlyAmounts: row.monthly_amounts,
  };
}

function toDriverWageItem(
  row: Database["public"]["Tables"]["driver_wage_items"]["Row"],
): DriverWageItem {
  return {
    lastOperation: toLastOperation(row.last_operation),
    id: row.id,
    regionId: row.region_id,
    month: row.month,
    driver: row.driver,
    companyName: row.company_name,
    name: row.name,
    amount: row.amount,
  };
}

function toOrderSource(
  row: Database["public"]["Tables"]["order_sources"]["Row"],
): OrderSource {
  return {
    lastOperation: toLastOperation(row.last_operation),
    id: row.id,
    regionId: row.region_id,
    companyName: row.company_name,
    shortName: row.short_name ?? "",
    contactName: row.contact_name,
    contactInfo: row.contact_info,
    address: row.address,
    color: row.color,
  };
}

function toCompany(
  row: Database["public"]["Tables"]["companies"]["Row"],
): Company {
  return {
    lastOperation: toLastOperation(row.last_operation),
    id: row.id,
    regionId: row.region_id,
    name: row.name,
    operationsManager: row.operations_manager,
    maintenanceManager: row.maintenance_manager,
    phone: row.phone,
    rollCallAddress: row.roll_call_address,
    garageAddress: row.garage_address,
    bankAccount: row.bank_account,
    taxRegistrationNumber: row.tax_registration_number,
    sealImage: row.seal_image,
  };
}

function toOrderRow(order: Order): Database["public"]["Tables"]["orders"]["Insert"] {
  return {
    id: order.id,
    region_id: order.regionId ?? "",
    import_batch_id: order.importBatchId ?? null,
    import_batch_index: order.importBatchIndex ?? null,
    split_group_id: order.splitGroupId ?? null,
    vehicle: order.vehicle,
    vehicle_plate: order.vehiclePlate ?? "",
    date: order.date,
    end_date: order.endDate,
    off_dates: order.offDates,
    customer: order.customer,
    phone: order.phone,
    pickup: order.pickup,
    destination: order.destination,
    flight_number: order.flightNumber,
    time: order.time,
    status: order.status,
    notes: order.notes,
    driver: order.driver,
    order_source: order.orderSource,
    company: order.company,
    sales_rep: order.salesRep,
    order_price: order.orderPrice,
    accounting_status: order.accountingStatus,
    invoice_status: order.invoiceStatus,
    invoice_sent_date: order.invoiceSentDate || null,
    deposit_method: order.depositMethod,
    deposit_date: order.depositDate || null,
    accounting_assignee: order.accountingAssignee,
    finance_note: order.financeNote,
    finance_by_date: order.financeByDate,
  };
}

function toDriverRow(driver: Driver): Database["public"]["Tables"]["drivers"]["Insert"] {
  const address = splitDriverAddress(driver.address, driver.postalCode);
  return {
    id: driver.id,
    region_id: driver.regionId ?? "",
    name: driver.name,
    reading: driver.reading,
    address: address.address,
    postal_code: address.postalCode,
    company_name: driver.companyName ?? "",
    phone: driver.phone,
    wechat: driver.wechat,
    whatsapp: driver.whatsapp,
    license_expiry: driver.licenseExpiry || null,
    employment_status: driver.employmentStatus ?? "在職",
    employment_type: driver.employmentType ?? "常勤",
    personal_slogan: driver.personalSlogan,
    bank_name: driver.bankName ?? "",
    bank_branch: driver.bankBranch ?? "",
    bank_account_type: driver.bankAccountType ?? "",
    bank_account_number: driver.bankAccountNumber ?? "",
    bank_account_holder: driver.bankAccountHolder ?? "",
  };
}

function toVehicleRow(vehicle: Vehicle): Database["public"]["Tables"]["vehicles"]["Insert"] {
  return {
    id: vehicle.id,
    region_id: vehicle.regionId ?? "",
    name: vehicle.name,
    plate: vehicle.plate,
    default_parking_fee: vehicle.defaultParkingFee,
    default_insurance_fee: vehicle.defaultInsuranceFee,
    owner_company: vehicle.ownerCompany,
    seats: vehicle.seats,
    fuel_type: vehicle.fuelType,
    inspection_expiry: vehicle.inspectionExpiry || null,
    liability_expiry: vehicle.liabilityExpiry || null,
    notes: vehicle.notes,
    status: vehicle.status,
    calendar_order: vehicle.calendarOrder ?? null,
    show_in_calendar: vehicle.showInCalendar ?? true,
  };
}

function toVehicleMonthlyFinanceRow(
  finance: VehicleMonthlyFinance,
): Database["public"]["Tables"]["vehicle_monthly_finances"]["Insert"] {
  return {
    id: finance.id,
    region_id: finance.regionId,
    vehicle_id: finance.vehicleId,
    month: finance.month,
    parking_fee: finance.parkingFee,
    insurance_fee: finance.insuranceFee,
    inspection_fee: finance.inspectionFee,
    repair_fee: finance.repairFee,
    supplies: finance.supplies,
    start_odometer: finance.startOdometer,
    end_odometer: finance.endOdometer,
  };
}

function toBalanceExpenseItemRow(
  item: BalanceExpenseItem,
): Database["public"]["Tables"]["balance_expense_items"]["Insert"] {
  return {
    kind: item.kind,
    id: item.id,
    region_id: item.regionId,
    company_name: item.companyName,
    name: item.name,
    monthly_amounts: item.monthlyAmounts,
  };
}

function toDriverWageItemRow(
  item: DriverWageItem,
): Database["public"]["Tables"]["driver_wage_items"]["Insert"] {
  return {
    id: item.id,
    region_id: item.regionId ?? "",
    month: item.month,
    driver: item.driver,
    company_name: item.companyName,
    name: item.name,
    amount: item.amount,
  };
}

function toOrderSourceRow(
  source: OrderSource,
): Database["public"]["Tables"]["order_sources"]["Insert"] {
  return {
    id: source.id,
    region_id: source.regionId ?? "",
    company_name: source.companyName,
    short_name: source.shortName ?? "",
    contact_name: source.contactName,
    contact_info: source.contactInfo,
    address: source.address,
    color: source.color,
  };
}

function toCompanyRow(
  company: Company,
): Database["public"]["Tables"]["companies"]["Insert"] {
  return {
    id: company.id,
    region_id: company.regionId ?? "",
    name: company.name,
    operations_manager: company.operationsManager,
    maintenance_manager: company.maintenanceManager,
    phone: company.phone,
    roll_call_address: company.rollCallAddress,
    garage_address: company.garageAddress,
    bank_account: company.bankAccount,
    tax_registration_number: company.taxRegistrationNumber,
    seal_image: company.sealImage,
  };
}

type SavedOperation = { id: string; lastOperation: LastOperation | null };
type SavedOperationRow = { id: string; last_operation: unknown };
const orderReceiptCleanupSchema = z.array(z.object({
  bucket: z.enum(["driver-finance-receipts", "driver-fuel-receipts"]),
  path: z.string().min(1),
}).strict());

class OrderReceiptCleanupError extends Error {}

async function companyMutationAllowed(
  supabase: Awaited<ReturnType<typeof getAuthenticatedProfile>>["supabase"],
  profile: AccountProfile, mutation: z.infer<typeof mutationSchema>,
) {
  if (profile.role !== "company") return true;
  if (!profile.companyId || mutation.upsert.some(record => record.regionId !== profile.regionId)) return false;
  if (mutation.collection === "orderSources") return mutation.upsert.length === 0 && mutation.deleteIds.length === 0;
  const tables = { orders: "orders", drivers: "drivers", vehicles: "vehicles", companies: "companies",
    vehicleMonthlyFinances: "vehicle_monthly_finances", balanceExpenseItems: "balance_expense_items",
    driverWageItems: "driver_wage_items" } as const;
  const table = tables[mutation.collection];
  if (mutation.collection === "orders" && mutation.upsert.some(item => item.company !== profile.company)) return false;
  if (mutation.collection === "drivers" && mutation.upsert.some(item => item.companyName !== profile.company)) return false;
  if (mutation.collection === "vehicles" && mutation.upsert.some(item => item.ownerCompany !== profile.company)) return false;
  if (mutation.collection === "companies" && mutation.upsert.some(item => item.id !== profile.companyId)) return false;
  if (mutation.collection === "balanceExpenseItems" && mutation.upsert.some(item => item.companyName !== profile.company)) return false;
  if (mutation.collection === "driverWageItems" && mutation.upsert.some(item => item.companyName !== profile.company)) return false;
  if (mutation.collection === "vehicleMonthlyFinances") {
    for (const item of mutation.upsert) {
      const { data, error } = await supabase.from("vehicles").select("id").eq("id", item.vehicleId).maybeSingle();
      if (error) throw error;
      if (!data) return false;
    }
  }
  const existing = mutation.collection === "orders"
    ? mutation.upsert.filter(item => mutation.expectedVersions.some(version => version.id === item.id && version.exists)).map(item => item.id)
    : mutation.upsert.map(item => item.id);
  for (const id of [...new Set([...existing, ...mutation.deleteIds])]) {
    const { data, error } = await supabase.from(table).select("id").eq("id", id).maybeSingle();
    if (error) throw error;
    if (!data && (mutation.deleteIds.includes(id) || mutation.collection === "orders" || mutation.collection === "companies")) return false;
    if (!data && mutation.collection !== "orders" && mutation.collection !== "companies") {
      // New business records are allowed, but an existing foreign ID must never be overwritten.
      const { count, error: countError } = await createAdminClient().from(table).select("id", { count: "exact", head: true }).eq("id", id);
      if (countError) throw countError;
      if (count) return false;
    }
  }
  return true;
}

function toSavedOperations(rows: SavedOperationRow[] | null): SavedOperation[] {
  return (rows ?? []).map((row) => ({
    id: row.id,
    lastOperation: toLastOperation(row.last_operation),
  }));
}

async function applyMutation(
  supabase: Awaited<ReturnType<typeof getAuthenticatedProfile>>["supabase"],
  mutation: z.infer<typeof mutationSchema>,
): Promise<SavedOperation[]> {
  let saved: SavedOperation[] = [];
  if (mutation.collection === "orders") {
    if (mutation.upsert.length) {
      const versions = new Map(mutation.expectedVersions.map(version => [version.id, version]));
      const entries = mutation.upsert.map(order => {
          const version = versions.get(order.id)!;
          return { row: toOrderRow(order), exists: version.exists, version: version.version };
        });
      const { data, error } = mutation.rangeConfirmation
        ? await supabase.rpc("save_order_date_range", { entry: entries[0], confirmation: mutation.rangeConfirmation.token })
        : await supabase.rpc(mutation.protectDateRange ? "save_orders_if_unchanged_v2" : "save_orders_if_unchanged", { entries });
      if (error) throw error;
      saved = toSavedOperations(z.array(z.object({ id: idSchema, last_operation: z.unknown() })).parse(data));
    }
    if (mutation.deleteIds.length) {
      const admin = createAdminClient();
      const { data, error } = await supabase.rpc("delete_orders_with_related_data", {
        target_order_ids: mutation.deleteIds,
      });
      if (error) throw error;
      const receipts = orderReceiptCleanupSchema.parse(data);
      for (const bucket of ["driver-finance-receipts", "driver-fuel-receipts"] as const) {
        const paths = [...new Set(receipts.filter((receipt) => receipt.bucket === bucket).map((receipt) => receipt.path))];
        if (!paths.length) continue;
        const { error: storageError } = await admin.storage.from(bucket).remove(paths);
        if (storageError) {
          throw new OrderReceiptCleanupError(
            `訂単已削除，但关联小票文件清理失败（${bucket}）。請联系管理员检查存储清理。`,
          );
        }
      }
    }
  } else if (mutation.collection === "drivers") {
    if (mutation.upsert.length) {
      const { data, error } = await supabase.from("drivers")
        .upsert(mutation.upsert.map(toDriverRow)).select("id, last_operation");
      if (error) throw error;
      saved = toSavedOperations(data);
    }
    if (mutation.deleteIds.length) {
      const { error } = await supabase.from("drivers").delete().in("id", mutation.deleteIds);
      if (error) throw error;
    }
  } else if (mutation.collection === "vehicles") {
    if (mutation.upsert.length) {
      const { data, error } = await supabase.from("vehicles")
        .upsert(mutation.upsert.map(toVehicleRow)).select("id, last_operation");
      if (error) throw error;
      saved = toSavedOperations(data);
    }
    if (mutation.deleteIds.length) {
      const { error } = await supabase.from("vehicles").delete().in("id", mutation.deleteIds);
      if (error) throw error;
    }
  } else if (mutation.collection === "vehicleMonthlyFinances") {
    if (mutation.upsert.length) {
      const { data, error } = await supabase
        .from("vehicle_monthly_finances")
        .upsert(mutation.upsert.map(toVehicleMonthlyFinanceRow)).select("id, last_operation");
      if (error) throw error;
      saved = toSavedOperations(data);
    }
    if (mutation.deleteIds.length) {
      const { error } = await supabase
        .from("vehicle_monthly_finances")
        .delete()
        .in("id", mutation.deleteIds);
      if (error) throw error;
    }
  } else if (mutation.collection === "balanceExpenseItems") {
    if (mutation.upsert.length) {
      const { data, error } = await supabase
        .from("balance_expense_items")
        .upsert(mutation.upsert.map(toBalanceExpenseItemRow)).select("id, last_operation");
      if (error) throw error;
      saved = toSavedOperations(data);
    }
    if (mutation.deleteIds.length) {
      const { error } = await supabase
        .from("balance_expense_items")
        .delete()
        .in("id", mutation.deleteIds);
      if (error) throw error;
    }
  } else if (mutation.collection === "driverWageItems") {
    if (mutation.upsert.length) {
      const { data, error } = await supabase
        .from("driver_wage_items")
        .upsert(mutation.upsert.map(toDriverWageItemRow)).select("id, last_operation");
      if (error) throw error;
      saved = toSavedOperations(data);
    }
    if (mutation.deleteIds.length) {
      const { error } = await supabase
        .from("driver_wage_items")
        .delete()
        .in("id", mutation.deleteIds);
      if (error) throw error;
    }
  } else if (mutation.collection === "orderSources") {
    if (mutation.upsert.length) {
      const rows = mutation.upsert.map(toOrderSourceRow);
      const { data, error } = await supabase.from("order_sources")
        .upsert(rows).select("id, last_operation");
      if (error) {
        // Until the short_name migration is applied, save everything else and keep existing data intact.
        const shortNameColumnMissing =
          error.code === "PGRST204" && error.message.includes("short_name");
        if (!shortNameColumnMissing) throw error;
        if (rows.some((row) => row.short_name)) {
          throw new Error("数据库尚未添加来源簡称字段，請先执行 order_source_short_name 迁移后再保存簡称。");
        }
        const { data: fallbackData, error: fallbackError } = await supabase
          .from("order_sources")
          .upsert(rows.map((row) => {
            const legacyRow = { ...row };
            delete legacyRow.short_name;
            return legacyRow;
          })).select("id, last_operation");
        if (fallbackError) throw fallbackError;
        saved = toSavedOperations(fallbackData);
      } else {
        saved = toSavedOperations(data);
      }
    }
    if (mutation.deleteIds.length) {
      const { error } = await supabase
        .from("order_sources")
        .delete()
        .in("id", mutation.deleteIds);
      if (error) throw error;
    }
  } else if (mutation.collection === "companies") {
    if (mutation.upsert.length) {
      const { data, error } = await supabase
        .from("companies")
        .upsert(mutation.upsert.map(toCompanyRow)).select("id, last_operation");
      if (error) throw error;
      saved = toSavedOperations(data);
    }
    if (mutation.deleteIds.length) {
      const { error } = await supabase
        .from("companies")
        .delete()
        .in("id", mutation.deleteIds);
      if (error) throw error;
    }
  }
  return saved;
}

export async function GET() {
  try {
    const { supabase, profile } = await getAuthenticatedProfile();
    if (!profile) {
      return jsonResponse({ error: "請先登录。" }, { status: 401 });
    }

    const [regions, orders, drivers, vehicles, orderSources, companies] = await Promise.all([
      readAllPages((from, to) =>
        supabase.from("regions").select("*").order("id").range(from, to),
      ),
      readAllPages((from, to) =>
        supabase.from("orders").select("*").order("date").order("id").range(from, to),
      ),
      readAllPages((from, to) =>
        supabase.from("drivers").select("*").order("name").order("id").range(from, to),
      ),
      readAllPages((from, to) =>
        supabase.from("vehicles").select("*").order("name").order("id").range(from, to),
      ),
      readAllPages((from, to) =>
        supabase
          .from("order_sources")
          .select("*")
          .order("company_name")
          .order("id")
          .range(from, to),
      ),
      readAllPages((from, to) =>
        supabase.from("companies").select("*").order("name").order("id").range(from, to),
      ),
    ]);
    let vehicleMonthlyFinances: Database["public"]["Tables"]["vehicle_monthly_finances"]["Row"][] = [];
    let vehicleMonthlyFinanceMigrationPending = false;
    if (canViewCompanyFinances(profile.role)) {
    try {
      vehicleMonthlyFinances = await readAllPages((from, to) =>
        supabase
          .from("vehicle_monthly_finances")
          .select("*")
          .order("month")
          .order("vehicle_id")
          .range(from, to),
      );
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "PGRST205" ||
        !("message" in error) ||
        typeof error.message !== "string" ||
        !error.message.includes("vehicle_monthly_finances")
      ) {
        throw error;
      }
      vehicleMonthlyFinanceMigrationPending = true;
      console.warn(
        "Vehicle monthly finance migration is not applied; loading the rest of the dashboard without monthly finance records.",
      );
    }
    }
    let balanceExpenseItems: Database["public"]["Tables"]["balance_expense_items"]["Row"][] = [];
    let balanceExpensesMigrationPending = false;
    if (canViewCompanyFinances(profile.role)) {
    try {
      balanceExpenseItems = await readAllPages((from, to) =>
        supabase
          .from("balance_expense_items")
          .select("*")
          .order("company_name")
          .order("name")
          .range(from, to),
      );
    } catch (error) {
      if (
        typeof error !== "object" ||
        error === null ||
        !("code" in error) ||
        error.code !== "PGRST205" ||
        !("message" in error) ||
        typeof error.message !== "string" ||
        !error.message.includes("balance_expense_items")
      ) {
        throw error;
      }
      balanceExpensesMigrationPending = true;
      console.warn(
        "Balance expenses migration is not applied; loading the rest of the dashboard without expense items.",
      );
    }
    }
    let driverWageItems: Database["public"]["Tables"]["driver_wage_items"]["Row"][] = [];
    let driverWageItemsMigrationPending = false;
    if (canViewCompanyFinances(profile.role)) {
      try {
        driverWageItems = await readAllPages((from, to) =>
          supabase
            .from("driver_wage_items")
            .select("*")
            .order("month")
            .order("driver")
            .order("company_name")
            .order("id")
            .range(from, to),
        );
      } catch (error) {
        if (
          typeof error !== "object" ||
          error === null ||
          !("code" in error) ||
          error.code !== "PGRST205" ||
          !("message" in error) ||
          typeof error.message !== "string" ||
          !error.message.includes("driver_wage_items")
        ) {
          throw error;
        }
        driverWageItemsMigrationPending = true;
        console.warn(
          "Driver wage item migration is not applied; loading the rest of the dashboard without manual wage items.",
        );
      }
    }

    return jsonResponse({
      profile,
      regions: (regions as Region[]),
      orders: orders.map(toOrder),
      drivers: drivers.map(toDriver),
      vehicles: vehicles.map(toVehicle),
      vehicleMonthlyFinances: vehicleMonthlyFinances.map(toVehicleMonthlyFinance),
      vehicleMonthlyFinanceMigrationPending,
      balanceExpenseItems: balanceExpenseItems.map(toBalanceExpenseItem),
      balanceExpensesMigrationPending,
      driverWageItems: driverWageItems.map(toDriverWageItem),
      driverWageItemsMigrationPending,
      orderSources: orderSources.map(toOrderSource),
      companies: companies.map(toCompany),
    });
  } catch (error) {
    console.error("Failed to load dashboard data.", error);
    return jsonResponse(
      { error: "无法读取業務数据，請检查 Supabase 配置和数据库迁移。" },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, profile } = await getAuthenticatedProfile();
    if (!profile) {
      return jsonResponse({ error: "請先登录。" }, { status: 401 });
    }
    if (!canManageBusiness(profile.role))
      return jsonResponse({ error: "访客账号只读，不能修改业务数据。" }, { status: 403 });

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: "請求内容不是有效的 JSON。" }, { status: 400 });
    }
    if (typeof body === "object" && body !== null && "collection" in body &&
      body.collection === "orders" && !("expectedVersions" in body)) {
      return jsonResponse({ error: "页面版本已过期，当前修改未保存。請先保留输入内容，重新载入后核对。" }, { status: 409 });
    }
    const parsed = mutationSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse({ error: "提交的数据格式不正确。" }, { status: 400 });
    }
    if (
      !canManageCompanyFinances(profile.role) &&
      (parsed.data.collection === "vehicleMonthlyFinances" ||
        parsed.data.collection === "balanceExpenseItems" ||
        parsed.data.collection === "driverWageItems")
    ) {
      return jsonResponse({ error: "仅管理员可以管理車両统计、收支平衡及運転士工資手動项目。" }, { status: 403 });
    }
    if (parsed.data.deleteIds.length > 0) {
      const passwordCheck = verifyDeletePassword(parsed.data.deletePassword);
      if (!passwordCheck.configured) {
        return jsonResponse({ error: "服务器尚未配置削除专用密码。" }, { status: 503 });
      }
      if (!passwordCheck.valid) {
        return jsonResponse({ error: "削除专用密码错误，請检查后重试。" }, { status: 403 });
      }
    }

    if (
      !canViewAllRegions(profile.role) &&
      parsed.data.upsert.some((record) => record.regionId !== profile.regionId)
    ) {
      return jsonResponse({ error: "不能在其他地域新增或修改数据。" }, { status: 403 });
    }
    if (!await companyMutationAllowed(supabase, profile, parsed.data))
      return jsonResponse({ error: "只能修改所属公司在本地域的数据。" }, { status: 403 });

    const saved = await applyMutation(supabase, parsed.data);
    if (parsed.data.upsert.length) {
      if (saved.length !== new Set(parsed.data.upsert.map((record) => record.id)).size) {
        throw new Error("Unable to confirm all saved records.");
      }
    }
    return jsonResponse({ ok: true, saved });
  } catch (error) {
    console.error("Failed to persist dashboard data.", error);
    if (
      typeof error === "object" && error !== null &&
      "code" in error && error.code === "PGRST204" &&
      "message" in error && typeof error.message === "string" &&
      error.message.includes("'split_group_id' column of 'orders'")
    ) {
      return jsonResponse(
        { error: "数据库尚未添加订单拆分来源字段，請先执行 20261127000000_order_split_lineage.sql 迁移后再保存。" },
        { status: 503 },
      );
    }
    if (
      typeof error === "object" && error !== null &&
      "code" in error && error.code === "PGRST204" &&
      "message" in error && typeof error.message === "string" &&
      error.message.includes("'show_in_calendar' column of 'vehicles'")
    ) {
      return jsonResponse(
        { error: "数据库尚未添加车辆日歴显示状态，請先执行 20261208000000_vehicle_calendar_visibility.sql 后再保存车辆。" },
        { status: 503 },
      );
    }
    if (
      typeof error === "object" && error !== null &&
      "code" in error && error.code === "PGRST204" &&
      "message" in error && typeof error.message === "string" &&
      /'(address|company_name|postal_code|employment_status|employment_type)' column of 'drivers'/.test(error.message)
    ) {
      return jsonResponse(
        { error: "数据库尚未添加完整的運転士字段，請先执行住所、邮编、在職状态及雇用类别迁移（20261125000000、20261126000000、20261128000000、20261207000000）后再保存。" },
        { status: 503 },
      );
    }
    if (error instanceof OrderReceiptCleanupError) {
      return jsonResponse({ error: error.message }, { status: 500 });
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "PT409" &&
      "message" in error && error.message === "ORDER_RANGE_BOOKED") {
      return jsonResponse({ error: "移出日期存在已入账或无法安全取消的账目，本次未保存。请先处理账目并重新核对日期。" }, { status: 409 });
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "PT409" &&
      "message" in error && error.message === "ORDER_RANGE_CHANGED") {
      return jsonResponse({ error: "派单或申报在确认后已变化，本次未保存。请保留草稿，重新载入并核对后再确认。" }, { status: 409 });
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "PT409" &&
      "message" in error && error.message === "ORDER_RANGE_HAS_RECORDS") {
      return jsonResponse({ error: "移出的日期仍有派单或财务申报等关联记录，当前修改未保存。請恢复日期并先处理相关记录。" }, { status: 409 });
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "PT409") {
      return jsonResponse({ error: "訂単已被其他操作更新，当前修改未保存。請保留或复制输入内容，重新载入后核对再操作。" }, { status: 409 });
    }
    if (
      typeof error === "object" && error !== null &&
      "code" in error && error.code === "PGRST202" &&
      "message" in error && typeof error.message === "string" &&
      error.message.includes("delete_orders_with_related_data")
    ) {
      return jsonResponse(
        { error: "数据库尚未应用订单关联数据削除迁移，请先执行 20261118000000_order_cascade_delete.sql。" },
        { status: 503 },
      );
    }
    if (typeof error === "object" && error !== null && "code" in error && error.code === "PDR01") {
      return jsonResponse(
        { error: "訂単已关联運転士派单或执行歴史，不能永久削除；請改为取消訂単。歴史記録和小票会保留。" },
        { status: 409 },
      );
    }
    if (
      typeof error === "object" && error !== null &&
      "code" in error && error.code === "PGRST204" &&
      "message" in error && typeof error.message === "string" &&
      /import_batch_(id|index)/.test(error.message)
    ) {
      return jsonResponse(
        { error: "数据库尚未添加导入批次字段，請先执行 20261102000000_order_import_batches.sql 迁移后再保存訂単。" },
        { status: 500 },
      );
    }
    return jsonResponse(
      { error: "保存失败，数据尚未确认写入，請检查网络和数据库权限。" },
      { status: 500 },
    );
  }
}
