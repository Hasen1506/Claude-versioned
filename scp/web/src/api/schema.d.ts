// Auto-generated from Python Pydantic models in scp/engine/scp/
export interface components {
  schemas: {
    "BucketSize": "day" | "week" | "month";
    "ConfirmationStrategy": "win" | "gain" | "redistribute" | "fill" | "lose";
    "DemandKind": "forecast" | "sales_order";
    "EventKind": "promo" | "price_change" | "launch" | "competitor" | "store_opening" | "disruption" | "other";
    "ForecastModelId": "naive" | "seasonal_naive" | "moving_average" | "ses" | "holt_damped" | "holt_winters" | "croston" | "sba" | "tsb" | "regression" | "combination" | "timesfm" | "theta" | "sarima" | "hw_mult" | "stl_ets" | "gbdt_ml" | "rf_ml" | "ridge_lag_ml" | "stack_meta";
    "ForecastPeriod": "week" | "month";
    "LocationType": "plant" | "dc" | "warehouse" | "store" | "supplier" | "customer";
    "LotSizePolicy": "L4L" | "FIXED" | "EOQ" | "POQ" | "MIN_MAX" | "PPB" | "LUC" | "GROFF";
    "MovementType": "opening" | "receipt" | "issue" | "sale" | "transfer_out" | "scrap" | "adjustment" | "return" | "status";
    "MrpType": "deterministic" | "reorder_point" | "none" | "ddmrp";
    "NegativeStock": "refuse" | "allow" | "found";
    "OutlierMethod": "none" | "mad";
    "PriceControl": "standard" | "moving_average";
    "ProcurementType": "any" | "make" | "external";
    "ProductType": "FG" | "SFG" | "RM" | "PKG";
    "Putaway": "fixed" | "add_to_stock" | "next_empty";
    "ReceiptKind": "purchase" | "production" | "transfer";
    "ResourceKind": "machine" | "line" | "labor" | "tool";
    "SafetyStockMethod": "none" | "fixed" | "days_of_supply" | "service_level" | "fill_rate";
    "SelectionMetric": "mase" | "wape" | "rmse";
    "SopMode": "cost" | "profit";
    "StockType": "unrestricted" | "quality" | "blocked";
    "Strategy": "MTS" | "MTS_CONSUME" | "MTO" | "ATO" | "ASSEMBLY";
    "TaskKind": "putaway" | "pick" | "move";
    "TransportMode": "truck_ftl" | "truck_ltl" | "reefer" | "rail" | "sea" | "air" | "courier" | "pipeline";
    "Access": {
      "link": string;
      "company": string;
      "supplier": string;
      "created_by": string;
    };
    "AccountBalance": {
      "company": string;
      "account": string;
      "name": string;
      "group": string;
      "nature": string;
      "party": string;
      "party_name": string;
      "debit": number;
      "credit": number;
      "balance": number;
    };
    "AccountCheck": {
      "company": string;
      "what": string;
      "journal": number;
      "expected": number;
      "ok": boolean;
      "why": string;
    };
    "AccountConfirm": {
      "password": string;
      "code": string;
      "confirm": string;
    };
    "AccountDelete": {
      "password": string;
      "code": string;
      "confirm": string;
      "choices": Record<string, string>;
    };
    "AccountRow": {
      "code": string;
      "name": string;
      "group": string;
      "nature": string;
      "ledger": string;
    };
    "AccountingExport": {
      "name": string;
      "text": string;
    };
    "AccountingView": {
      "as_of": string;
      "period_start": string;
      "period_end": string;
      "currency": string;
      "companies": (components["schemas"]["BooksCompany"])[];
      "accounts": (components["schemas"]["AccountRow"])[];
      "balances": (components["schemas"]["AccountBalance"])[];
      "parties": (components["schemas"]["AccountBalance"])[];
      "vouchers": (components["schemas"]["Voucher"])[];
      "voucher_count": number;
      "checks": (components["schemas"]["AccountCheck"])[];
      "production_wip": (components["schemas"]["ProductionWip"])[];
      "notes": (string)[];
    };
    "AccuracyRecord": {
      "location": string;
      "product": string;
      "start": string;
      "end": string;
      "forecast": number;
      "actual": number;
    };
    "AccuracyReport": {
      "series": (components["schemas"]["AccuracySeries"])[];
      "forecast": number;
      "actual": number;
      "wmape": (number | null);
      "bias": (number | null);
      "accuracy": (number | null);
      "periods": number;
    };
    "AccuracySeries": {
      "location": string;
      "product": string;
      "forecast": number;
      "actual": number;
      "abs_error": number;
      "wmape": (number | null);
      "bias": (number | null);
      "accuracy": (number | null);
      "weeks": (components["schemas"]["AccuracyWeek"])[];
    };
    "AccuracyWeek": {
      "start": string;
      "end": string;
      "forecast": number;
      "actual": number;
    };
    "AckMessage": {
      "message_id": string;
      "orders": (components["schemas"]["ErpAck"])[];
    };
    "ActionReport": {
      "ok": boolean;
      "message": string;
      "movements": (string)[];
      "doc": (string | null);
      "id": (string | null);
      "sent": (string)[];
      "short_orders": (components["schemas"]["ShortOrder"])[];
    };
    "ActualsRequest": {
      "dataset": components["schemas"]["Dataset"];
      "as_of"?: (string | null);
    };
    "ActualsView": {
      "as_of": string;
      "stock": (components["schemas"]["StockRow"])[];
      "open_orders": (components["schemas"]["OpenOrderRow"])[];
      "accuracy": components["schemas"]["AccuracyReport"];
      "movements": number;
      "unmatched": (string)[];
      "unbooked": (components["schemas"]["Unbooked"] | null);
      "yields": (components["schemas"]["YieldRow"])[];
      "sales": components["schemas"]["SalesPace"];
    };
    "AddShiftChip": {
      "kind": ("add_shift");
      "resource": string;
    };
    "AdjustBillInput": {
      "kind": ("adjust_bill");
      "reference": string;
      "reason": string;
      "amount_minor": number;
    };
    "AllocateBankReturn": {
      "legs": (components["schemas"]["BankReturnLeg"])[];
      "advice": string;
      "late_reason": string;
      "kind": ("allocate_return");
      "line": string;
    };
    "Allocation": {
      "id": string;
      "product"?: (string | null);
      "family"?: (string | null);
      "customers"?: (string)[];
      "start": string;
      "end": string;
      "qty": number;
      "fallback": ("next_period" | "reject");
      "carry_forward": boolean;
    };
    "AllocationUse": {
      "id": string;
      "product": (string | null);
      "family": (string | null);
      "carry_forward": boolean;
      "customers": (string)[];
      "start": string;
      "end": string;
      "qty": number;
      "used": number;
      "fallback": string;
    };
    "ApiKey": {
      "id": string;
      "name": string;
      "role": string;
      "prefix": string;
      "created_by": string;
      "created_at": string;
      "last_used": (string | null);
      "revoked_at": (string | null);
      "token": (string | null);
    };
    "AppSettings": {
      "company": string;
      "place": string;
      "product_type": components["schemas"]["ProductType"];
      "days_back": number;
      "order_type": string;
      "purchase_type": string;
      "purchase_ledger": string;
      "data_centre": ("in" | "com" | "eu" | "com.au" | "jp" | "ca" | "sa");
      "customer": string;
      "api_version": string;
      "database": string;
      "odoo_api": ("jsonrpc" | "json2");
    };
    "AppliedOrder": {
      "order": string;
      "receipt": string;
      "product": string;
      "location": string;
      "qty": number;
      "start_date": string;
      "due_date": string;
      "was_start": (string | null);
      "was_due": string;
      "new": boolean;
    };
    "ApplyReport": {
      "ok": boolean;
      "applied": (components["schemas"]["AppliedOrder"])[];
      "skipped": Record<string, string>;
    };
    "Approval": {
      "level": string;
      "by": string;
      "on": string;
      /** What the order was worth then, in the company's currency. */
      "value"?: (number | null);
    };
    "ApprovalSetting": {
      "approval": boolean;
    };
    "ApproveSupplierPayment": {
      "kind": ("approve_supplier_payment");
      "instruction": string;
      "routing": components["schemas"]["PaymentRouting"];
    };
    "AskAnswer": {
      "question": string;
      "intent": ("why_late" | "what_if" | "who_owns" | "at_risk" | "unknown");
      "understood": string;
      "answer": string;
      "findings": (components["schemas"]["Finding"])[];
      "proposals": (components["schemas"]["Proposal"])[];
      "suggestions": (string)[];
      "scenario": (components["schemas"]["ScenarioOut"] | null);
      "currency": string;
      "more": number;
    };
    "AskBody": {
      "question": string;
      "dataset": components["schemas"]["Dataset"];
    };
    "AskRequest": {
      "question": string;
    };
    "AtpNode": {
      "location": string;
      "product": string;
      "rlt_days": (number | null);
      "on_hand": number;
      "dates": (string)[];
      "receipts": (number)[];
      "other_demand": (number)[];
      "promised": (number)[];
      "cumulative": (number)[];
      "available": ((number | null))[];
      "shortage_date": (string | null);
      "shortage_qty": number;
    };
    "AuthConfig": {
      "signup": ("open" | "invite" | "closed");
      "require_signin": boolean;
      "first_account": boolean;
      "notice": (string | null);
      "mail": boolean;
      "sso": (string | null);
      "password_min": number;
    };
    "BacktestPoint": {
      "origin": number;
      "step": number;
      "start": string;
      "actual": number;
      "forecast": number;
    };
    "BankAccountOpening": {
      "id": string;
      "company": string;
      "starts_on": string;
      "opening_minor": number;
    };
    "BankCashRef": {
      "order": string;
      "voucher": string;
    };
    "BankMatchEvent": {
      "date": string;
      "targets": (components["schemas"]["BankCashRef"])[];
      "allocation"?: (components["schemas"]["BankReturnAllocation"] | null);
      "supplier_payment"?: (components["schemas"]["SupplierCashRef"] | null);
      "supplier_clearing"?: (components["schemas"]["SupplierClearing"] | null);
    };
    "BankMatchInput": {
      "kind": ("match_bank");
      "cash_voucher": string;
      "account": string;
      "statement_line": string;
      "reference": string;
      "amount_minor": number;
      "currency": string;
    };
    "BankParty": {
      "name": string;
      "bic": string;
      "iban": string;
      "local_account": string;
    };
    "BankReturnAllocation": {
      "legs": (components["schemas"]["BankReturnLeg"])[];
      "advice": string;
      "late_reason": string;
    };
    "BankReturnLeg": {
      "original": components["schemas"]["BankCashRef"];
      "amount_minor": number;
    };
    "BankStatementHeader": {
      "account": string;
      "number": string;
      "starts_on": string;
      "ends_on": string;
      "opening_minor": number;
      "closing_minor": number;
      "line_count": number;
    };
    "Batch": {
      "product": string;
      "id": string;
      "made_on"?: (string | null);
      "expires_on"?: (string | null);
      "supplier_batch": string;
      "note": string;
    };
    "Bin": {
      "location": string;
      "id": string;
      "storage_type": string;
      "walk": number;
      "max_qty"?: (number | null);
      "max_kg"?: (number | null);
      "product"?: (string | null);
      "min_qty"?: (number | null);
      "blocked": boolean;
    };
    "BinRow": {
      "bin": string;
      "storage_type": string;
      "walk": number;
      "product": (string | null);
      "batch": (string | null);
      "stock_type": (components["schemas"]["StockType"] | null);
      "qty": number;
      "since": (string | null);
      "expires_on": (string | null);
      "fill": (number | null);
      "blocked": boolean;
      "fixed_for": (string | null);
    };
    "Binding": {
      "kind": ("resource" | "overtime" | "supplier" | "lane" | "storage" | "shelf_life");
      "id": string;
      "bucket": number;
      "label": string;
      "limit": number;
      "used": number;
      "shadow_price": number;
      "unit": string;
      "valid_up": (number | null);
      "valid_down": (number | null);
    };
    "BomAlternative": {
      "id": string;
      "name": string;
      "from_qty": number;
      "to_qty"?: (number | null);
      "components"?: (components["schemas"]["BomItem"])[];
    };
    "BomItem": {
      "product": string;
      "qty": number;
      "scrap": number;
      "operation"?: (number | null);
      "fixed_qty": boolean;
      "valid_from"?: (string | null);
      "valid_to"?: (string | null);
      "change": string;
    };
    "BooksCompany": {
      "id": string;
      "name": string;
      "tally_name": string;
      "vouchers": number;
      "profit": number;
    };
    "BopRow": {
      "order": string;
      "location": string;
      "product": string;
      "priority": number;
      "segment": (string | null);
      "strategy": (string | null);
      "before_confirmed": number;
      "before_on_time": number;
      "after_confirmed": number;
      "after_on_time": number;
      "outcome": ("gained" | "lost" | "unchanged" | "changed");
    };
    "BopSegment": {
      "name": string;
      "priorities"?: (number)[];
      "customers"?: (string)[];
      "products"?: (string)[];
      "strategy": components["schemas"]["ConfirmationStrategy"];
      "sort": ("priority_date" | "date" | "qty_desc");
    };
    "BranchRequest": {
      "name": string;
      "note"?: string;
    };
    "BucketMoney": {
      "bucket": number;
      "revenue": number;
      "cost": number;
      "margin": number;
      "stock_value": number;
    };
    "BucketOut": {
      "index": number;
      "start": string;
      "end": string;
      "label": string;
    };
    "BucketValue": {
      "bucket": number;
      "label": string;
      "capacity": number;
      "added": number;
      "shadow_price": number;
      "valid_headroom": (number | null);
      "estimate": number;
    };
    "Budget": {
      "month": string;
      "product"?: (string | null);
      "family"?: (string | null);
      "qty": number;
      "revenue"?: (number | null);
    };
    "Calendar": {
      "id": string;
      "name": string;
      "workdays"?: (number)[];
      "holidays"?: (string)[];
    };
    "CamtAccountBinding": {
      "account_sha256": string;
      "starts_on": string;
    };
    "CamtFile": {
      "kind": ("link_camt_source" | "import_camt");
      "account": string;
      "xml": string;
    };
    "CamtFiles": {
      "kind": ("link_camt_pages" | "import_camt_pages");
      "account": string;
      "files": (string)[];
    };
    "CamtOriginal": {
      "message_id": string;
      "file_sha256": string;
      "byte_count": number;
      "pages": (number)[];
    };
    "CamtSourceEvidence": {
      "format": ("camt.053.001.08");
      "message_id": string;
      "byte_count": number;
      "originals"?: (components["schemas"]["CamtOriginal"])[];
    };
    "CancelSupplierPayment": {
      "kind": ("cancel_supplier_payment");
      "instruction": string;
    };
    "CapacityAppraisal": {
      "id": string;
      "name": string;
      "resource": string;
      "added_hours_per_week": number;
      "capex": number;
      "fixed_cost_per_year": number;
      "life_years": number;
      "discount_rate": number;
      "horizon_days": number;
      "dual_estimate": number;
      "within_range": boolean;
      "objective_saving": number;
      "cash_delta": number;
      "fill_rate_before": number;
      "fill_rate_after": number;
      "annual_cash": number;
      "annual_net": number;
      "npv": number;
      "irr": (number | null);
      "payback_years": (number | null);
      "cash_flows": (number)[];
      "buckets": (components["schemas"]["BucketValue"])[];
    };
    "CapacityChange": {
      "valid_from": string;
      "valid_to"?: (string | null);
      "units"?: (number | null);
      "shifts"?: ((components["schemas"]["Shift"])[] | null);
      "shifts_per_day"?: (number | null);
      "efficiency"?: (number | null);
      "note": string;
    };
    "CapacityOption": {
      "id": string;
      "name": string;
      "resource": string;
      "added_hours_per_week": number;
      "capex": number;
      "fixed_cost_per_year": number;
      "life_years": number;
    };
    "Carrier": {
      "id": string;
      "name": string;
      "rates": (components["schemas"]["FreightRate"])[];
      "payment_days": number;
      "blocked": boolean;
      "note": string;
    };
    "CarrierBankAccount": {
      "id": string;
      "company": string;
      "starts_on": string;
      "opening_minor": number;
      "currency": string;
      "camt_source"?: (components["schemas"]["CamtAccountBinding"] | null);
    };
    "CarrierBankLine": {
      "id": string;
      "company": string;
      "account": string;
      "statement_line": string;
      "date": string;
      "reference": string;
      "amount_minor": number;
      "currency": string;
      "reversal": boolean;
      "return_source_checked": boolean;
      "trace_ids"?: (string)[];
      "included_fee_minor"?: (number | null);
      "unresolved_charges": boolean;
      "requires_allocation": boolean;
      "supplier_debit"?: (components["schemas"]["SupplierDebitSource"] | null);
      "history"?: (components["schemas"]["BankMatchEvent"])[];
    };
    "CarrierBankMatch": {
      "kind": ("match_bank");
      "date": string;
      "cash_voucher": string;
      "account": string;
      "statement_line": string;
      "reference": string;
      "amount_minor": number;
      "released": boolean;
    };
    "CarrierBankPeriod": {
      "account": string;
      "number": string;
      "starts_on": string;
      "ends_on": string;
      "opening_minor": number;
      "closing_minor": number;
      "line_count": number;
      "id": string;
      "file_sha256": string;
      "line_ids": (string)[];
      "camt_source"?: (components["schemas"]["CamtSourceEvidence"] | null);
    };
    "CarrierBankReversal": {
      "kind": ("reverse_bank_cash");
      "date": string;
      "reverses": string;
      "original_line": string;
      "statement_line": string;
      "reference": string;
      "amount_minor": number;
      "bank_account": string;
      "late_reason": string;
      "allocated": boolean;
    };
    "CarrierBankTieOut": {
      "period": components["schemas"]["CarrierBankPeriod"];
      "ledger_opening_minor": number;
      "ledger_closing_minor": number;
      "opening_timing_minor": number;
      "closing_timing_minor": number;
      "has_timing": boolean;
      "unmatched_lines": (string)[];
      "unmatched_vouchers": (string)[];
      "reconciled": boolean;
    };
    "CarrierBankTiming": {
      "account": string;
      "voucher": string;
      "statement_line": string;
      "bank_date": string;
      "posting_date": string;
      "amount_minor": number;
      "reason": string;
      "additional_vouchers": (string)[];
    };
    "CarrierBankView": {
      "lines": (components["schemas"]["CarrierBankLine"])[];
      "unmatched_cash": (components["schemas"]["CarrierCash"])[];
      "periods": (components["schemas"]["CarrierBankTieOut"])[];
      "reversible_cash": (components["schemas"]["ReversibleCash"])[];
      "locked_lines": (string)[];
      "timing": (components["schemas"]["CarrierBankTiming"])[];
      "unmatched_supplier_cash": (components["schemas"]["SupplierBankCash"])[];
    };
    "CarrierBill": {
      "voucher": string;
      "order": string;
      "carrier": string;
      "name": string;
      "company": string;
      "reference": string;
      "date": string;
      "due_on": string;
      "amount": number;
      "credited_on": (string | null);
      "credit_reference": string;
      "payments": (components["schemas"]["CarrierPayment"])[];
      "events": (((((components["schemas"]["CarrierBillAdjustment"] | components["schemas"]["CarrierRefund"]) | components["schemas"]["CarrierBankMatch"]) | components["schemas"]["CarrierBankReversal"]) | components["schemas"]["FreightLandedCost"]))[];
      "statement_vouchers": (string)[];
      "open": number;
      "status": ("to pay" | "paid" | "credited" | "refund due" | "refunded");
      "unreconciled_cash": (string)[];
      "legacy_unmatched_cash": (string)[];
    };
    "CarrierBillAdjustment": {
      "kind": ("adjust_bill");
      "date": string;
      "reference": string;
      "reason": string;
      "amount_minor": number;
    };
    "CarrierCash": {
      "order": string;
      "voucher": string;
      "company": string;
      "carrier": string;
      "date": string;
      "reference": string;
      "amount_minor": number;
      "bank_account": (string | null);
    };
    "CarrierPayment": {
      "date": string;
      "amount": number;
      "reference": string;
      "discount": number;
      "fx_rate"?: (number | null);
      "bank_account"?: (string | null);
    };
    "CarrierRefund": {
      "kind": ("refund_bill");
      "date": string;
      "reference": string;
      "amount_minor": number;
      "bank_account"?: (string | null);
    };
    "CarrierRow": {
      "carrier": string;
      "name": string;
      "orders": number;
      "planned": number;
      "billed": number;
      "to_pay": number;
      "rejected": number;
    };
    "CaseInfo": {
      "example": string;
      "company_name": string;
      "title": string;
      "label": string;
      "brief": string;
      "questions": (string)[];
      "scenarios": (components["schemas"]["ScenarioIn"])[];
    };
    "CashView": {
      "currency": string;
      "start": string;
      "weeks": (components["schemas"]["CashWeek"])[];
      "receipts": number;
      "payments": number;
      "lowest": number;
      "lowest_week": (string | null);
      "overdue_in": number;
      "overdue_out": number;
      "later_in": number;
      "later_out": number;
      "unpriced": number;
      "notes": (string)[];
    };
    "CashWeek": {
      "start": string;
      "receipts": number;
      "payments": number;
      "net": number;
      "cumulative": number;
      "by": Record<string, number>;
    };
    "ChallanLine": {
      "product": string;
      "qty": number;
      "value": number;
      "capital_goods": boolean;
      "location": string;
      "movements"?: (string)[];
    };
    "ChallanLineRow": {
      "product": string;
      "product_name": string;
      "hsn": string;
      "unit": string;
      "location": string;
      "qty": number;
      "value": number;
      "capital_goods": boolean;
      "used": number;
      "unused": number;
      "lost": number;
      "at_job_worker": number;
      "due": string;
      "days_left": number;
    };
    "ChallanPartInput": {
      "product": string;
      "qty": number;
      "capital_goods"?: boolean;
    };
    "ChallanReturn": {
      "date": string;
      "kind": ("processed" | "unused" | "lost");
      "product": string;
      "qty": number;
      "reference": string;
      "movements"?: (string)[];
      "used": Record<string, number>;
    };
    "ChallanRow": {
      "id": string;
      "job_worker": string;
      "job_worker_name": string;
      "job_worker_gstin": string;
      "ship_from": string;
      "ship_from_name": string;
      "ship_from_gstin": string;
      "order": string;
      "order_product": (string | null);
      "order_product_name": string;
      "order_open": boolean;
      "sent_on": string;
      "vehicle": string;
      "charge": number;
      "processed": number;
      "status": string;
      "due": (string | null);
      "days_left": (number | null);
      "value_out": number;
      "value_sent": number;
      "lines": (components["schemas"]["ChallanLineRow"])[];
      "returns": (components["schemas"]["ChallanReturn"])[];
      "note": string;
    };
    "Changeover": {
      "resource"?: (string | null);
      "from_group": string;
      "to_group": string;
      "hours": number;
    };
    "Check": {
      "label": string;
      "expected": unknown;
      "actual": unknown;
      "tolerance": (number | null);
      "passed": boolean;
      "why": string;
    };
    "Choice": {
      "carrier": (string | null);
      "name": string;
      "mode": components["schemas"]["TransportMode"];
      "vehicles": number;
      "cost": number;
      "too_small": boolean;
    };
    "Cite": {
      "kind": ("product" | "location" | "customer" | "supplier" | "resource" | "order" | "receipt" | "demand" | "exception" | "rule");
      "id": string;
      "label": string;
      "href": string;
    };
    "Clash": {
      "id": string;
      "list": string;
      "record": string;
      "mine_removed": boolean;
      "theirs_removed": boolean;
      "fields": (components["schemas"]["FieldClash"])[];
      "kept": string;
      "group": string;
    };
    "ClearSupplierStatement": {
      "kind": ("clear_supplier_statement");
      "line": string;
      "allocations"?: (components["schemas"]["SupplierInvoiceAllocation"])[];
      "reason": string;
      "instruction"?: (string | null);
    };
    "ClosedOrder": {
      "kind": string;
      "id": string;
      "location": string;
      "product": string;
      "counterparty"?: (string | null);
      "ordered_qty": number;
      "delivered_qty": number;
      "due_date": string;
      "promised_date"?: (string | null);
      "first_delivery"?: (string | null);
      "last_delivery"?: (string | null);
      "closed_on": string;
      "po"?: (string | null);
      "price"?: (number | null);
      "confirmed_date"?: (string | null);
      "cancelled": boolean;
      "source_order"?: (Record<string, unknown> | null);
      "source_confirmations"?: (Record<string, unknown>)[];
      "confirmed_on_time_qty"?: (number | null);
    };
    "CoProduct": {
      "product": string;
      "qty": number;
      "cost_share": number;
    };
    "CollectionDiff": {
      "collection": string;
      "added": number;
      "removed": number;
      "changed": number;
      "items": (components["schemas"]["ItemChange"])[];
    };
    "CommandRecord": {
      "id": string;
      "kind": string;
      "action": string;
      "posting_date": string;
      "revision": number;
      "at": string;
      "by": string;
      "engine_commit": string;
      "request_hash": string;
      "parameters": Record<string, unknown>;
      "result": Record<string, unknown>;
    };
    "CommandRequest": {
      "id": string;
      "base_revision": number;
      "posting_date": string;
      "kind": ("purchasing" | "sales" | "stock" | "transport" | "intercompany" | "outside" | "quality" | "sop" | "orders" | "production_cost" | "carrier_bank" | "scenario_publication");
      "action": string;
      "parameters"?: Record<string, unknown>;
    };
    "CommandResult": {
      "id": string;
      "revision": number;
      "duplicate": boolean;
      "engine_commit": string;
      "result": Record<string, unknown>;
      "company": components["schemas"]["CompanyDoc"];
    };
    "CompanyChoice": {
      "id": string;
      "name": string;
      "role": string;
      "members": (Record<string, string>)[];
    };
    "CompanyDoc": {
      "meta": components["schemas"]["CompanyMeta"];
      "dataset": Record<string, unknown>;
    };
    "CompanyMeta": {
      "id": string;
      "name": string;
      "role": string;
      "revision": number;
      "updated_at": string;
      "updated_by": string;
      "created_at": string;
      "size": number;
      "approval": boolean;
      "pending": number;
      "places": (string)[];
      "families": (string)[];
      "two_step": boolean;
      "needs_two_step": boolean;
    };
    "CompareRequest": {
      "a": components["schemas"]["Dataset"];
      "b": components["schemas"]["Dataset"];
      "label_a"?: string;
      "label_b"?: string;
    };
    "CompareRow": {
      "method": string;
      "name": string;
      "kpis": components["schemas"]["ScheduleKpis"];
      "seconds": number;
      "best": boolean;
    };
    "Comparison": {
      "a": string;
      "b": string;
      "diff": components["schemas"]["DatasetDiff"];
      "plan_a": components["schemas"]["PlanSummary"];
      "plan_b": components["schemas"]["PlanSummary"];
    };
    "ConfirmLine": {
      "order": string;
      "qty"?: (number | null);
      "date"?: (string | null);
      "parts"?: ((components["schemas"]["ConfirmPart"])[] | null);
    };
    "ConfirmPart": {
      "date": string;
      "qty": number;
    };
    "Confirmation": {
      "order": string;
      "ship_from": string;
      "ship_date": string;
      "date": string;
      "qty": number;
      "method": ("atp" | "rlt" | "ctp");
      "goods_issue"?: (string | null);
    };
    "ConfirmedDelivery": {
      "date": string;
      "qty": number;
    };
    "Consolidation": {
      "stock_entities": number;
      "stock_group": number;
      "transit_entities": number;
      "transit_group": number;
      "unrealised": number;
      "differences_entities": number;
      "differences_group": number;
      "sales": number;
      "cost": number;
      "margin": number;
      "margin_before": number;
      "realised": number;
      "cost_of_sales_entities": number;
      "cost_of_sales_group": number;
    };
    "ContractLine": {
      "product": string;
      "price": number;
      "target_qty"?: (number | null);
    };
    "ContractLineView": {
      "product": string;
      "price": number;
      "target_qty": (number | null);
      "ordered": number;
      "left": (number | null);
    };
    "ContractView": {
      "id": string;
      "supplier": string;
      "location": (string | null);
      "valid_from": string;
      "valid_to": string;
      "currency": string;
      "target_value": (number | null);
      "ordered_value": number;
      "status": ("active" | "not started" | "expired" | "used up");
      "lines": (components["schemas"]["ContractLineView"])[];
      "attention": (string)[];
      "supplier_reference": string;
      "note": string;
    };
    "CostLine": {
      "category": string;
      "plan": number;
      "sources": number;
      "served": number;
      "unabsorbed": number;
      "difference": number;
    };
    "CostlyOverride": {
      "location": string;
      "product": string;
      "start": string;
      "label": string;
      "author": string;
      "actual": number;
      "adjusted": number;
      "final": number;
      "cost": number;
    };
    "CountInput": {
      "location": string;
      "product": string;
      "qty": (number | null);
      "batch"?: (string | null);
      "stock_type"?: (components["schemas"]["StockType"] | null);
    };
    "CountItem": {
      "location": string;
      "product": string;
      "batch"?: (string | null);
      "stock_type": components["schemas"]["StockType"];
      "book_qty": number;
      "counted"?: (number | null);
      "counted_by"?: (string | null);
    };
    "CreatePoRequest": {
      "dataset": components["schemas"]["Dataset"];
      "lines"?: ((components["schemas"]["RequisitionPick"])[] | null);
      "order_date"?: (string | null);
      "plan_sha256"?: (string | null);
    };
    "CreatePoResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "report": components["schemas"]["CreateReport"];
    };
    "CreateReport": {
      "ok": boolean;
      "created": (components["schemas"]["CreatedPo"])[];
      "lines": Record<string, string>;
      "skipped": Record<string, string>;
    };
    "CreatedPo": {
      "id": string;
      "supplier": string;
      "location": string;
      "currency": string;
      "value": number;
      "lines": (string)[];
      "approved": boolean;
      "notes": (string)[];
    };
    "Csrf": {
      "csrf": string;
    };
    "CtpStep": {
      "kind": ("transfer" | "make" | "buy" | "stock" | "component" | "capacity");
      "location": string;
      "product": string;
      "qty": number;
      "start": (string | null);
      "end": (string | null);
      "note": string;
    };
    "Customer": {
      "customer": string;
      "contact": string;
      "email": string;
      "phone": string;
      "payment_terms"?: (string | null);
      "credit_limit"?: (number | null);
      "discount": number;
      "tax_rate"?: (number | null);
      "incoterms": string;
      "blocked": boolean;
      "block_reason": string;
    };
    "CustomerPrice": {
      "customer": string;
      "product": string;
      "price": number;
      "scales"?: (components["schemas"]["PriceScale"])[];
      "discount": number;
    };
    "VariantOption": {
      "product": string;
      "group": string;
      "code": string;
      "name": string;
      "price_delta"?: number;
      "add_product"?: (string | null);
      "add_qty"?: number;
      "material_factor"?: number;
      "cost_delta"?: number;
    };
    "VariantsView": {
      "currency": string;
      "products": ({ "product": string; "name": string; "plant": string; "plant_name": string; "groups": ({ "group": string; "options": (components["schemas"]["VariantOption"])[] })[] })[];
      "customers": ({ "id": string; "name": string })[];
      "orders": ({ "order": string; "product": string; "name": string; "customer": string; "qty": number; "due_date": string; "price": (number | null) })[];
    };
    "VariantConfig": {
      "product": string;
      "name": string;
      "plant": string;
      "qty": number;
      "unit_cost": (number | null);
      "unit_price": (number | null);
      "margin": (number | null);
      "missing_costs": (string)[];
      "parts": ({ "product": string; "name": string; "added": boolean; "per_unit": number; "required": number; "on_hand": number; "unit_cost": (number | null) })[];
      "date": (string | null);
      "date_note": string;
    };
    "CustomerPriceChip": {
      "kind": ("customer_price");
      "customer": string;
      "pct": number;
    };
    "CustomerRow": {
      "customer": string;
      "credit_limit": (number | null);
      "open_orders": number;
      "to_bill": number;
      "receivable": number;
      "exposure": number;
      "overdue": number;
      "headroom": (number | null);
      "payment_terms": string;
      "blocked": boolean;
      "reminder_due": number;
    };
    "CvSuggestion": {
      "location": string;
      "product": string;
      "current": (number | null);
      "suggested": number;
    };
    "Cycle": {
      "id": string;
      "month": string;
      "status": string;
      "created_at": string;
      "created_by": string;
      "next": (string | null);
      "steps": (components["schemas"]["CycleStep"])[];
      "log": (components["schemas"]["CycleLog"])[];
    };
    "CycleClass": {
      "cls": string;
      "items": number;
      "per_year": number;
      "due": number;
      "counted": number;
      "exact": number;
      "accuracy": (number | null);
      "difference_value": number;
    };
    "CycleCounting": {
      "a_share": number;
      "b_share": number;
      "counts_a": number;
      "counts_b": number;
      "counts_c": number;
      "lookback_days": number;
      "block": boolean;
    };
    "CycleLog": {
      "at": string;
      "actor": string;
      "action": string;
      "detail": string;
    };
    "CyclePlan": {
      "as_of": string;
      "location": (string | null);
      "rows": (components["schemas"]["CycleRow"])[];
      "classes": (components["schemas"]["CycleClass"])[];
      "due": number;
      "currency": string;
      "notes": (string)[];
    };
    "CycleRow": {
      "location": string;
      "product": string;
      "cls": string;
      "by_hand": boolean;
      "used_value": number;
      "share": number;
      "per_year": number;
      "last_counted": (string | null);
      "next_due": (string | null);
      "due": boolean;
      "overdue_days": number;
      "on_doc": (string | null);
    };
    "CycleStep": {
      "step": string;
      "label": string;
      "owner": string;
      "status": string;
      "signed_by": string;
      "signed_at": (string | null);
      "note": string;
      "version_id": (string | null);
      "figures": (components["schemas"]["Figures"] | null);
    };
    "CycleSummary": {
      "id": string;
      "month": string;
      "status": string;
      "next": (string | null);
      "signed": number;
    };
    "DataQualityRow": {
      "code": string;
      "severity": string;
      "title": string;
      "count": number;
      "examples": (string)[];
    };
    "Dataset": {
      "schema_version": ("1");
      "settings": components["schemas"]["Settings"];
      "calendars"?: (components["schemas"]["Calendar"])[];
      "locations"?: (components["schemas"]["Location"])[];
      "products"?: (components["schemas"]["Product"])[];
      "customer_prices"?: (components["schemas"]["CustomerPrice"])[];
      "variant_options"?: (components["schemas"]["VariantOption"])[];
      "customers"?: (components["schemas"]["Customer"])[];
      "payment_terms"?: (components["schemas"]["PaymentTerms"])[];
      "location_products"?: (components["schemas"]["LocationProduct"])[];
      "mrp_groups"?: (components["schemas"]["MrpGroup"])[];
      "resources"?: (components["schemas"]["Resource"])[];
      "production_sources"?: (components["schemas"]["ProductionSource"])[];
      "purchasing_sources"?: (components["schemas"]["PurchasingSource"])[];
      "lanes"?: (components["schemas"]["TransportLane"])[];
      "vendors"?: (components["schemas"]["Vendor"])[];
      "purchase_orders"?: (components["schemas"]["PurchaseOrder"])[];
      "cancelled_purchase_orders"?: (components["schemas"]["PurchaseOrder"])[];
      "purchasing": components["schemas"]["PurchasingSettings"];
      "contracts"?: (components["schemas"]["PurchaseContract"])[];
      "supplier_invoices"?: (components["schemas"]["SupplierInvoice"])[];
      "purchase_valuation"?: (components["schemas"]["PurchaseValuationBasis"])[];
      "supplier_returns"?: (components["schemas"]["SupplierReturn"])[];
      "sales_orders"?: (components["schemas"]["SalesOrder"])[];
      "quotations"?: (components["schemas"]["Quotation"])[];
      "deliveries"?: (components["schemas"]["Delivery"])[];
      "invoices"?: (components["schemas"]["Invoice"])[];
      "returns"?: (components["schemas"]["ReturnOrder"])[];
      "sales": components["schemas"]["SalesSettings"];
      "demand"?: (components["schemas"]["DemandRecord"])[];
      "receipts"?: (components["schemas"]["ScheduledReceipt"])[];
      "history"?: (components["schemas"]["SalesHistory"])[];
      "forecasting": components["schemas"]["ForecastSettings"];
      "events"?: (components["schemas"]["DemandEvent"])[];
      "npi"?: (components["schemas"]["NpiRule"])[];
      "overrides"?: (components["schemas"]["ForecastOverride"])[];
      "family_overrides"?: (components["schemas"]["FamilyOverride"])[];
      "forecast_snapshots"?: (components["schemas"]["ForecastSnapshot"])[];
      "inventory": components["schemas"]["InventorySettings"];
      "sop": components["schemas"]["SopSettings"];
      "stock_targets"?: (components["schemas"]["StockTarget"])[];
      "budgets"?: (components["schemas"]["Budget"])[];
      "changeovers"?: (components["schemas"]["Changeover"])[];
      "scheduling": components["schemas"]["ScheduleSettings"];
      "allocations"?: (components["schemas"]["Allocation"])[];
      "substitutions"?: (components["schemas"]["Substitution"])[];
      "confirmations"?: (components["schemas"]["Confirmation"])[];
      "promising": components["schemas"]["PromiseSettings"];
      "movements"?: (components["schemas"]["GoodsMovement"])[];
      "batches"?: (components["schemas"]["Batch"])[];
      "inventory_docs"?: (components["schemas"]["InventoryDoc"])[];
      "storage_types"?: (components["schemas"]["StorageType"])[];
      "bins"?: (components["schemas"]["Bin"])[];
      "putaway_rules"?: (components["schemas"]["PutawayRule"])[];
      "warehouse_tasks"?: (components["schemas"]["WarehouseTask"])[];
      "waves"?: (components["schemas"]["Wave"])[];
      "carriers"?: (components["schemas"]["Carrier"])[];
      "freight_orders"?: (components["schemas"]["FreightOrder"])[];
      "carrier_bank_accounts"?: (components["schemas"]["CarrierBankAccount"])[];
      "carrier_bank_lines"?: (components["schemas"]["CarrierBankLine"])[];
      "carrier_bank_periods"?: (components["schemas"]["CarrierBankPeriod"])[];
      "supplier_payment_instructions"?: (components["schemas"]["SupplierPaymentInstruction"])[];
      "transport": components["schemas"]["TransportSettings"];
      "third_party_orders"?: (components["schemas"]["ThirdPartyOrder"])[];
      "challans"?: (components["schemas"]["JobWorkChallan"])[];
      "job_work": components["schemas"]["JobWorkSettings"];
      "shipping_notices"?: (components["schemas"]["ShippingNotice"])[];
      "entities"?: (components["schemas"]["LegalEntity"])[];
      "transfer_prices"?: (components["schemas"]["TransferPrice"])[];
      "intercompany_invoices"?: (components["schemas"]["IntercompanyInvoice"])[];
      "closed_orders"?: (components["schemas"]["ClosedOrder"])[];
      "accuracy"?: (components["schemas"]["AccuracyRecord"])[];
      "rolled_weeks"?: (components["schemas"]["RolledWeek"])[];
      "execution": components["schemas"]["ExecutionSettings"];
      "finance": components["schemas"]["FinanceSettings"];
      "production_cost_postings"?: (components["schemas"]["ProductionCostPosting"])[];
      "tower": components["schemas"]["TowerSettings"];
    };
    "DatasetDiff": {
      "identical": boolean;
      "collections": (components["schemas"]["CollectionDiff"])[];
      "changes": number;
    };
    "DdmrpRow": {
      "location": string;
      "product": string;
      "positioned": boolean;
      "adu": number;
      "dlt": number;
      "ltf": number;
      "lt_band": ("short" | "medium" | "long");
      "vf": number;
      "var_band": ("low" | "medium" | "high");
      "red_base": number;
      "red_safety": number;
      "red": number;
      "yellow": number;
      "green": number;
      "tor": number;
      "toy": number;
      "tog": number;
      "on_hand": number;
      "open_supply": number;
      "qualified_demand": number;
      "nfp": number;
      "zone": ("red" | "yellow" | "green" | "over");
      "priority": number;
      "order_qty": number;
      "unit_value": number;
      "average_on_hand": number;
      "average_value": number;
    };
    "Decision": {
      "decision": ("approve" | "reject" | "withdraw");
      "note": string;
    };
    "DeemedSupply": {
      "challan": string;
      "job_worker": string;
      "job_worker_name": string;
      "product": string;
      "product_name": string;
      "qty": number;
      "value": number;
      "tax_rate": number;
      "tax": number;
      "sent_on": string;
      "due": string;
    };
    "Deleted": {
      "deleted_at": string;
      "done": (string)[];
    };
    "DeletionPlan": {
      "alone": (components["schemas"]["CompanyChoice"])[];
      "shared": (components["schemas"]["CompanyChoice"])[];
      "member": (components["schemas"]["CompanyChoice"])[];
    };
    "Delivery": {
      "id": string;
      "customer": string;
      "ship_from": string;
      "created_on": string;
      "planned_on": string;
      "lines": (components["schemas"]["DeliveryLine"])[];
      "packages"?: (number | null);
      "gross_kg"?: (number | null);
      "issued_on"?: (string | null);
      "movements"?: (string)[];
      "pod_on"?: (string | null);
      "pod_by": string;
      "pod_note": string;
      "note": string;
    };
    "DeliveryLine": {
      "order": string;
      "product": string;
      "qty": number;
      "picked"?: (number | null);
      "batch"?: (string | null);
      "final": boolean;
      "received"?: (number | null);
    };
    "DeliveryView": {
      "id": string;
      "customer": string;
      "ship_from": string;
      "planned_on": string;
      "status": string;
      "qty": number;
      "lines": number;
      "packages": (number | null);
      "gross_kg": (number | null);
      "issued_on": (string | null);
      "pod_on": (string | null);
      "short": number;
      "invoiced": boolean;
    };
    "DemandChip": {
      "kind": ("demand");
      "pct": number;
      "products": (string)[];
    };
    "DemandEvent": {
      "id": string;
      "name": string;
      "kind": components["schemas"]["EventKind"];
      "products"?: (string)[];
      "locations"?: (string)[];
      "start": string;
      "end": string;
      "lift"?: (number | null);
    };
    "DemandLine": {
      "location": string;
      "product": string;
      "price": number;
      "demand": (number)[];
      "sales": (number)[];
      "backlog": (number)[];
      "lost": (number)[];
      "marginal_cost": (number)[];
    };
    "DemandRecord": {
      "id"?: (string | null);
      "location": string;
      "product": string;
      "date": string;
      "qty": number;
      "kind": components["schemas"]["DemandKind"];
      "priority": number;
      "complete_delivery"?: boolean;
      "ordered_qty"?: (number | null);
      "price"?: (number | null);
      "customer_ref"?: string;
      "order"?: (string | null);
      "discount"?: number;
      "substitute_for"?: (string | null);
      "fulfilled_confirmations"?: (components["schemas"]["Confirmation"])[];
      "period_days"?: (number | null);
      "original_date"?: (string | null);
      "original_period_days"?: (number | null);
      "made_on"?: (string | null);
      "original_qty"?: (number | null);
      "high_qty"?: (number | null);
      "released"?: boolean;
    };
    "DropShipReport": {
      "message": string;
      "orders": (string)[];
    };
    "DropShipView": {
      "as_of": string;
      "currency": string;
      "orders": (components["schemas"]["ThirdPartyRow"])[];
      "open_value": number;
      "margin": number;
    };
    "DropShipment": {
      "date": string;
      "qty": number;
      "reference": string;
      "final": boolean;
      "short"?: (number | null);
      "fx_rate"?: (number | null);
      "reversed_on"?: (string | null);
      "reversal_reason"?: string;
    };
    "DroppedSeries": {
      "location": string;
      "product": string;
    };
    "Economics": {
      "revenue": number;
      "purchase": number;
      "production": number;
      "transport": number;
      "holding": number;
      "overtime": number;
      "backlog_penalty": number;
      "lost_penalty": number;
      "ss_penalty": number;
      "total_cost": number;
      "profit": number;
      "valued_at_cost": number;
      "unpriced": (string)[];
    };
    "EmailChange": {
      "password": string;
      "email": string;
      "code": string;
    };
    "EmailVerify": {
      "token": string;
    };
    "EntityRow": {
      "id": string;
      "name": string;
      "tax_id": string;
      "places": (string)[];
      "stock": number;
      "sales": number;
      "cost": number;
      "margin": number;
      "purchases": number;
      "billed": number;
      "tax": number;
      "receivable": number;
      "payable": number;
    };
    "ErpAck": {
      "kind": ("purchase_order" | "production_order" | "transfer_order");
      "id": string;
      "erp_ref": string;
      "version": string;
      "sent_to_supplier": boolean;
    };
    "ErpLine": {
      "product": string;
      "qty": number;
      "date": string;
      "price"?: (number | null);
    };
    "ErpOrder": {
      "number": string;
      "customer": string;
      "order_date"?: (string | null);
      "customer_ref": string;
      "payment_terms"?: (string | null);
      "lines"?: (components["schemas"]["ErpLine"])[];
      "cancelled": boolean;
      "note": string;
    };
    "ErpPosting": {
      "ref": string;
      "action": ("receive" | "ship" | "deliver" | "move" | "scrap");
      "order"?: (string | null);
      "qty"?: (number | null);
      "date"?: (string | null);
      "final": boolean;
      "location"?: (string | null);
      "product"?: (string | null);
      "batch"?: (string | null);
      "expires_on"?: (string | null);
      "supplier_batch"?: (string | null);
      "stock_type"?: (components["schemas"]["StockType"] | null);
      "to_type"?: (components["schemas"]["StockType"] | null);
      "note": string;
    };
    "ErpStock": {
      "location": string;
      "product": string;
      "qty": number;
      "batch"?: (string | null);
      "expires_on"?: (string | null);
      "stock_type"?: (components["schemas"]["StockType"] | null);
    };
    "ExampleInfo": {
      "name": string;
      "title": string;
      "locations": number;
      "products": number;
      "case": boolean;
      "label": string;
      "brief": string;
    };
    "ExecutionSettings": {
      "firm_zone_days": number;
      "delivery_tolerance": number;
      "negative_stock": components["schemas"]["NegativeStock"];
      "quality_in_planning": boolean;
      "promise_firms": boolean;
      "price_control": components["schemas"]["PriceControl"];
      "cycle_counting": components["schemas"]["CycleCounting"];
    };
    "FamilyFigures": {
      "family": string;
      "budget_qty": number;
      "budget_revenue": number;
      "demand_qty": number;
      "demand_revenue": number;
      "supply_qty": (number | null);
      "supply_revenue": (number | null);
    };
    "FamilyOverride": {
      "family": string;
      "location"?: (string | null);
      "date": string;
      "qty"?: (number | null);
      "change"?: (number | null);
      "reason": string;
      "author": string;
    };
    "FamilyPeriod": {
      "start": string;
      "end": string;
      "label": string;
      "statistical": number;
      "final": number;
      "overridden": boolean;
      "override": (number | null);
    };
    "FamilyPlan": {
      "family": string;
      "series": number;
      "periods": (components["schemas"]["FamilyPeriod"])[];
    };
    "FieldChange": {
      "path": string;
      "a": unknown;
      "b": unknown;
    };
    "FieldChangeRow": {
      "seq": number;
      "revision": (number | null);
      "at": string;
      "user": string;
      "list": string;
      "record": string;
      "field": string;
      "old": unknown;
      "new": unknown;
    };
    "FieldClash": {
      "path": string;
      "base": unknown;
      "mine": unknown;
      "theirs": unknown;
    };
    "FieldMap": {
      "source"?: string;
      "value"?: (((string | number) | boolean) | null);
      "values"?: Record<string, string>;
      "factor"?: (number | null);
      "date_format"?: string;
    };
    "Figures": {
      "step": string;
      "currency": string;
      "planning_start": string;
      "months": (components["schemas"]["MonthFigures"])[];
      "families": (components["schemas"]["FamilyFigures"])[];
      "blocking": number;
      "warnings": number;
      "history_to": (string | null);
      "fill_rate": (number | null);
      "limits": (string)[];
      "unpriced": (string)[];
      "budgets": number;
      "notes": (string)[];
    };
    "FiguresRequest": {
      "dataset": components["schemas"]["Dataset"];
      "step": string;
    };
    "FinanceResult": {
      "ok": boolean;
      "currency": string;
      "sop_mode": (string | null);
      "reconciliation": (components["schemas"]["Reconciliation"] | null);
      "inventory": (components["schemas"]["InventoryValue"] | null);
      "serve": (components["schemas"]["ServeRow"])[];
      "capacity": (components["schemas"]["CapacityAppraisal"])[];
      "cash": (components["schemas"]["CashView"] | null);
      "notes": (string)[];
      "issues": (components["schemas"]["Issue"])[];
    };
    "FinanceSettings": {
      "closed_through"?: (string | null);
      "control_roles": Record<string, (string)[]>;
      "separate_payments": boolean;
      "inventory_count_limits"?: (components["schemas"]["InventoryCountLimits"] | null);
      "capacity_options"?: (components["schemas"]["CapacityOption"])[];
      "discount_rate"?: (number | null);
      "ledgers"?: Record<string, string>;
      "tally_bank_ledgers"?: Record<string, string>;
      "tally_company": string;
    };
    "Finding": {
      "text": string;
      "cites": (components["schemas"]["Cite"])[];
      "chain": (components["schemas"]["Step"])[];
    };
    "FirmReport": {
      "ok": boolean;
      "firmed": (components["schemas"]["FirmedOrder"])[];
      "skipped": Record<string, string>;
      "purchase_orders": (string)[];
      "notes": (string)[];
      "sent": (string)[];
    };
    "FirmRequest": {
      "dataset": components["schemas"]["Dataset"];
      "ids"?: ((string)[] | null);
      "within_days"?: (number | null);
      "starts"?: (Record<string, string> | null);
      "send"?: boolean;
      "plan_sha256"?: (string | null);
    };
    "FirmResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "report": components["schemas"]["FirmReport"];
    };
    "FirmedOrder": {
      "planned_id": string;
      "receipt_id": string;
      "kind": string;
      "location": string;
      "product": string;
      "qty": number;
      "start_date": string;
      "due_date": string;
      "reservations": number;
    };
    "FixOption": {
      "kind": string;
      "edits": (components["schemas"]["FixEdit"])[];
      "risk_before": number;
      "risk_after": number;
      "item_after": number;
      "on_time_before": number;
      "on_time_after": number;
      "cost_change": number;
      "cleared": number;
      "opened": number;
      "note": string;
    };
    "FixComparison": {
      "currency": string;
      "money_at_risk": number;
      "on_time": number;
      "open": number;
      "problems": ({ "item": components["schemas"]["WorkItem"]; "options": (components["schemas"]["FixOption"])[] })[];
    };
    "FixEdit": {
      "collection": string;
      "id": string;
      "field": string;
      "before": unknown;
      "value": unknown;
      "note": string;
    };
    "FixRequest": {
      "dataset": components["schemas"]["Dataset"];
      "key": string;
    };
    "FixResult": {
      "key": string;
      "action": string;
      "label": string;
      "edits": (components["schemas"]["FixEdit"])[];
      "before_total": number;
      "after_total": number;
      "before_item": number;
      "after_item": (number | null);
      "costs": (number | null);
      "cleared": (string)[];
      "opened": (string)[];
      "plan_ok": boolean;
      "note": string;
    };
    "Flow": {
      "kind": ("make" | "buy" | "transfer");
      "source_id": string;
      "location": string;
      "product": string;
      "origin": (string | null);
      "qty": (number)[];
      "unit_cost": number;
      "lead_buckets": number;
    };
    "ForecastModels": {
      "models": (components["schemas"]["ModelInfo"])[];
      "foundation": components["schemas"]["FoundationStatus"];
    };
    "ForecastOverride": {
      "location": string;
      "product": string;
      "date": string;
      "qty"?: (number | null);
      "change"?: (number | null);
      "reason": string;
      "author": string;
    };
    "ForecastPoint": {
      "start": string;
      "end": string;
      "label": string;
      "share": number;
      "statistical": number;
      "event_factor": number;
      "events": (string)[];
      "cannibalised": number;
      "override": (number | null);
      "override_reason": string;
      "override_author": string;
      "final": number;
      "lower": number;
      "upper": number;
      "released_qty": number;
    };
    "ForecastResult": {
      "ok": boolean;
      "period": ("week" | "month");
      "season_length": number;
      "periods": (string)[];
      "issues": (components["schemas"]["Issue"])[];
      "series": (components["schemas"]["Series"])[];
      "summary": components["schemas"]["Summary"];
      "foundation": components["schemas"]["FoundationStatus"];
      "families": ((components["schemas"]["FamilyPlan"])[] | null);
    };
    "ForecastSettings": {
      "period": components["schemas"]["ForecastPeriod"];
      "season_length"?: (number | null);
      "models"?: (components["schemas"]["ForecastModelId"])[];
      "selection_metric": components["schemas"]["SelectionMetric"];
      "backtest_origins": number;
      "backtest_horizon": number;
      "min_history_periods": number;
      "outlier_method": components["schemas"]["OutlierMethod"];
      "outlier_threshold": number;
      "abc_a": number;
      "abc_b": number;
      "xyz_x": number;
      "xyz_y": number;
      "interval": number;
      "service_levels"?: (Record<string, number> | null);
      "fva_lag": number;
      "released_inputs"?: (string | null);
    };
    "ForecastSnapshot": {
      "location": string;
      "product": string;
      "start": string;
      "end": string;
      "made": string;
      "naive": number;
      "statistical": number;
      "adjusted": number;
      "final": number;
      "overridden": boolean;
      "author": string;
    };
    "FoundationStatus": {
      "enabled": boolean;
      "available": boolean;
      "model": string;
      "license": string;
      "detail": string;
    };
    "FreightBillCredit": {
      "bill": string;
      "billed": number;
      "settled_on": string;
      "reference": string;
      "reason": string;
      "date": string;
      "due_on"?: (string | null);
      "entered_by": string;
    };
    "FreightLandedCost": {
      "kind": ("landed_cost");
      "date": string;
      "service": string;
      "receipt": string;
      "actual_minor": number;
      "absorbed_minor": number;
      "reverses"?: (number | null);
    };
    "FreightLine": {
      "kind": string;
      "id": string;
      "weight_kg": number;
      "share": number;
      "cost": number;
    };
    "FreightOrder": {
      "id": string;
      "lane": string;
      "mode": components["schemas"]["TransportMode"];
      "carrier"?: (string | null);
      "ship_from": string;
      "ship_to": string;
      "planned_on": string;
      "deliveries"?: (string)[];
      "transfers"?: (string)[];
      "purchases"?: (string)[];
      "weight_kg": number;
      "volume_m3": number;
      "weights": Record<string, number>;
      "units": Record<string, number>;
      "capacity_kg"?: (number | null);
      "capacity_m3"?: (number | null);
      "planned_cost": number;
      "status": string;
      "tendered_on"?: (string | null);
      "accepted_on"?: (string | null);
      "rejected_by"?: (string)[];
      "shipped_on"?: (string | null);
      "bill": string;
      "billed"?: (number | null);
      "settled_on"?: (string | null);
      "note": string;
      "bill_credits"?: (components["schemas"]["FreightBillCredit"])[];
      "bill_due_on"?: (string | null);
      "bill_entered_by": string;
      "bill_payments"?: (components["schemas"]["CarrierPayment"])[];
      "bill_events"?: (((((components["schemas"]["CarrierBillAdjustment"] | components["schemas"]["CarrierRefund"]) | components["schemas"]["CarrierBankMatch"]) | components["schemas"]["CarrierBankReversal"]) | components["schemas"]["FreightLandedCost"]))[];
    };
    "FreightRate": {
      "lane": string;
      "mode": components["schemas"]["TransportMode"];
      "per_shipment": number;
      "per_kg": number;
      "per_m3": number;
      "min_charge": number;
      "capacity_kg"?: (number | null);
      "capacity_m3"?: (number | null);
    };
    "FreightRow": {
      "order": components["schemas"]["FreightOrder"];
      "lines": (components["schemas"]["FreightLine"])[];
      "difference": (number | null);
      "pay_by": (string | null);
      "active_voucher": (string | null);
    };
    "FxChip": {
      "kind": ("fx");
      "currency": string;
      "pct": number;
    };
    "GoodsMovement": {
      "id": string;
      "date": string;
      "type": components["schemas"]["MovementType"];
      "location": string;
      "product": string;
      "qty": number;
      "standard_price"?: (number | null);
      "transfer_price"?: (number | null);
      "opening_standards": Record<string, Record<string, number>>;
      "fx_rate"?: (number | null);
      "reference"?: (string | null);
      "counterparty"?: (string | null);
      "final": boolean;
      "note": string;
      "batch"?: (string | null);
      "stock_type": components["schemas"]["StockType"];
      "sales_order"?: (string | null);
      "doc"?: (string | null);
      "mark"?: (string | null);
      "reversal_of"?: (string | null);
      "serials"?: (string)[];
      "erp_ref"?: (string | null);
      "bin"?: (string | null);
    };
    "Health": {
      "status": string;
      "version": string;
      "commit": string;
      "database": string;
      "up_seconds": number;
    };
    "HeldChange": {
      "id": number;
      "at": string;
      "by": string;
      "by_me": boolean;
      "summary": string;
      "status": string;
      "decided_by": string;
      "decided_at": string;
      "note": string;
      "changes": (components["schemas"]["FieldChangeRow"])[];
    };
    "Heuristic": {
      "id": string;
      "name": string;
      "what": string;
      "good_for": string;
      "sap": string;
    };
    "HistoryPoint": {
      "start": string;
      "label": string;
      "raw": number;
      "cleaned": number;
      "flag": (("event" | "outlier" | "stockout") | null);
      "events": (string)[];
    };
    "ImportBankPeriod": {
      "account": string;
      "number": string;
      "starts_on": string;
      "ends_on": string;
      "opening_minor": number;
      "closing_minor": number;
      "line_count": number;
      "kind": ("import_period");
      "csv": string;
    };
    "ImportJob": {
      "id": string;
      "name": string;
      "kind": string;
      "source_type": string;
      "source": string;
      "header_names": (string)[];
      "format": string;
      "day_first": boolean;
      "every": string;
      "at": string;
      "weekday": number;
      "enabled": boolean;
      "run_as": string;
      "next_run": (string | null);
      "last_run": (string | null);
      "last_status": string;
      "last_summary": string;
      "mapping": (components["schemas"]["Mapping"] | null);
      "paging": (components["schemas"]["Paging"] | null);
      "since": (string | null);
      "app": (components["schemas"]["AppSettings"] | null);
    };
    "ImportJobs": {
      "jobs": (components["schemas"]["ImportJob"])[];
      "folder": (string | null);
      "timezone": string;
      "kinds": (string)[];
      "fields": Record<string, (string)[]>;
      "apps": Record<string, (string)[]>;
      "secrets": Record<string, (string)[]>;
    };
    "ImportStatement": {
      "kind": ("import");
      "company": string;
      "account": string;
      "csv": string;
    };
    "InboxAction": {
      "kind": ("expedite" | "switch_supplier" | "overtime" | "split_delivery" | "push_out" | "sell_first" | "chase" | "pay" | "release" | "review");
      "label": string;
      "protects": number;
      "costs": (number | null);
      "href": string;
      "one_click": boolean;
      "why_not": string;
    };
    "InfoRecord": {
      "source_id": string;
      "product": string;
      "location": string;
      "price": number;
      "currency": string;
      "price_scales": (components["schemas"]["PriceScale"])[];
      "moq": number;
      "rounding_qty": (number | null);
      "lead_time_days": number;
      "lead_time_std_days": number;
      "measured": (components["schemas"]["LeadTimeSpread"] | null);
      "valid_from": (string | null);
      "valid_to": (string | null);
      "fixed": boolean;
      "blocked": boolean;
      "priority": number;
      "quota": (number | null);
      "vendor_material": string;
    };
    "IntercompanyActionRequest": {
      "dataset": components["schemas"]["Dataset"];
      "action": ("bill" | "cancel" | "pay");
      "id"?: (string | null);
      "movements"?: ((string)[] | null);
      "date"?: (string | null);
      "note"?: string;
      "amount"?: (number | null);
      "reference"?: string;
    };
    "IntercompanyActionResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "message": string;
      "invoices": (string)[];
    };
    "IntercompanyInvoice": {
      "id": string;
      "kind": ("invoice" | "credit_note");
      "date": string;
      "entered_by": string;
      "seller": string;
      "buyer": string;
      "ship_from": string;
      "ship_to": string;
      "split": ("" | "cgst_sgst" | "igst");
      "lines": (components["schemas"]["IntercompanyLine"])[];
      "cancelled": boolean;
      "cancelled_on"?: (string | null);
      "note": string;
      "payments"?: (components["schemas"]["Payment"])[];
    };
    "IntercompanyLine": {
      "movement": string;
      "order": string;
      "product": string;
      "qty": number;
      "price": number;
      "tax_rate": number;
    };
    "IntercompanyReport": {
      "message": string;
      "invoices": (string)[];
    };
    "IntercompanyView": {
      "as_of": string;
      "period_start": string;
      "period_end": string;
      "currency": string;
      "entities": (components["schemas"]["EntityRow"])[];
      "shipments": (components["schemas"]["ShipmentRow"])[];
      "orders": (components["schemas"]["OrderRow"])[];
      "invoices": (components["schemas"]["InvoiceRow"])[];
      "due": number;
      "due_value": number;
      "consolidation": components["schemas"]["Consolidation"];
      "notes": (string)[];
    };
    "InventoryCountLimits": {
      "item_minor": number;
      "document_minor": number;
      "reviewers"?: (string)[];
    };
    "InventoryDoc": {
      "id": string;
      "date": string;
      "status": string;
      "block": boolean;
      "items"?: (components["schemas"]["CountItem"])[];
      "note": string;
      "posted_doc"?: (string | null);
      "book_basis": ("frozen" | "at_count");
      "counted_on"?: (string | null);
    };
    "InventoryResult": {
      "ok": boolean;
      "currency": string;
      "carrying_rate": number;
      "planning_start": string;
      "horizon_days": number;
      "nodes": (components["schemas"]["NodeInventory"])[];
      "ddmrp": (components["schemas"]["DdmrpRow"])[];
      "pooling": (components["schemas"]["PoolingRow"])[];
      "totals": (components["schemas"]["Totals"] | null);
      "solver": (components["schemas"]["SolverInfo"] | null);
      "notes": (string)[];
      "issues": (components["schemas"]["Issue"])[];
    };
    "InventorySettings": {
      "default_demand_cv": number;
      "customer_service_days": number;
      "adu_window_days": number;
      "order_cycle_days": number;
      "lt_short_days": number;
      "lt_long_days": number;
      "ltf_short": number;
      "ltf_medium": number;
      "ltf_long": number;
      "cv_low": number;
      "cv_high": number;
      "vf_low": number;
      "vf_medium": number;
      "vf_high": number;
      "spike_factor": number;
    };
    "InventoryValue": {
      "start": number;
      "end": number;
      "avg": number;
      "buckets": (components["schemas"]["ValueBucket"])[];
      "locations": (components["schemas"]["LocationValue"])[];
      "types": (string)[];
    };
    "InviteAccept": {
      "token": string;
      "company": string;
    };
    "Invoice": {
      "id": string;
      "kind": ("invoice" | "credit_note");
      "customer": string;
      "date": string;
      "due_date": string;
      "entered_by": string;
      "entity"?: (string | null);
      "discount_date"?: (string | null);
      "discount": number;
      "payment_terms"?: (string | null);
      "lines": (components["schemas"]["InvoiceLine"])[];
      "tax_rate": number;
      "tax_split": ("" | "cgst_sgst" | "igst");
      "payments"?: (components["schemas"]["Payment"])[];
      "reference"?: (string | null);
      "sent_on"?: (string | null);
      "cancelled": boolean;
      "cancelled_on"?: (string | null);
      "note": string;
      "reminder_level": number;
      "reminded_on"?: (string | null);
    };
    "InvoiceLine": {
      "order"?: (string | null);
      "product": string;
      "qty": number;
      "price": number;
      "tax_rate"?: (number | null);
      "movements"?: (string)[];
      "ret"?: (string | null);
    };
    "InvoiceLineRow": {
      "movement": string;
      "order": string;
      "product": string;
      "product_name": string;
      "hsn": string;
      "unit": string;
      "qty": number;
      "price": number;
      "net": number;
      "tax_rate": number;
      "tax": number;
    };
    "InvoiceLineView": {
      "order": string;
      "product": string;
      "qty": number;
      "price": number;
      "amount": number;
      "order_price": (number | null);
      "received": number;
      "invoiced": number;
    };
    "InvoiceRow": {
      "id": string;
      "kind": string;
      "date": string;
      "seller": string;
      "seller_name": string;
      "seller_gstin": string;
      "seller_address": string;
      "buyer": string;
      "buyer_name": string;
      "buyer_gstin": string;
      "buyer_address": string;
      "ship_from": string;
      "ship_from_name": string;
      "ship_to": string;
      "ship_to_name": string;
      "place_of_supply": string;
      "split": string;
      "lines": (components["schemas"]["InvoiceLineRow"])[];
      "net": number;
      "cgst": number;
      "sgst": number;
      "igst": number;
      "tax": number;
      "total": number;
      "cancelled": boolean;
      "note": string;
      "paid": number;
      "open": number;
    };
    "InvoiceView": {
      "id": string;
      "kind": string;
      "customer": string;
      "date": string;
      "due_date": string;
      "net": number;
      "tax": number;
      "total": number;
      "open": number;
      "status": string;
      "days_overdue": number;
      "discount_until": (string | null);
      "discount_amount": number;
      "reminder_level": number;
      "reminded_on": (string | null);
      "reminder_due": number;
      "tax_parts": (components["schemas"]["TaxPart"])[];
    };
    "Issue": {
      "code": string;
      "severity": ("error" | "warning");
      "object_type": string;
      "object_id": string;
      "message": string;
      "hint": string;
      "field"?: (string | null);
    };
    "Itc04Row": {
      "table": string;
      "challan": string;
      "date": string;
      "job_worker": string;
      "job_worker_gstin": string;
      "job_worker_state": string;
      "their_challan": string;
      "product": string;
      "description": string;
      "hsn": string;
      "uqc": string;
      "qty": number;
      "value": (number | null);
      "goods": string;
      "kind": string;
    };
    "ItemChange": {
      "key": string;
      "change": string;
      "fields": (components["schemas"]["FieldChange"])[];
      "more": number;
    };
    "ItemResult": {
      "ref": string;
      "status": ("applied" | "unchanged" | "duplicate" | "refused");
      "message": string;
      "id": (string | null);
    };
    "JobInput": {
      "name": string;
      "kind": string;
      "source_type": ("url" | "folder" | "api" | "tally" | "zoho" | "shopify" | "odoo");
      "source": string;
      "app"?: (components["schemas"]["AppSettings"] | null);
      "secrets"?: (Record<string, string> | null);
      "mapping"?: (components["schemas"]["Mapping"] | null);
      "paging"?: (components["schemas"]["Paging"] | null);
      "headers"?: (Record<string, string> | null);
      "format"?: ("csv" | "json");
      "day_first"?: boolean;
      "every": ("hour" | "day" | "week");
      "at": string;
      "weekday": number;
      "enabled"?: boolean;
    };
    "JobWorkChallan": {
      "id": string;
      "job_worker": string;
      "ship_from": string;
      "order": string;
      "sent_on": string;
      "lines": (components["schemas"]["ChallanLine"])[];
      "charge": number;
      "vehicle": string;
      "returns"?: (components["schemas"]["ChallanReturn"])[];
      "closed_on"?: (string | null);
      "cancelled": boolean;
      "note": string;
    };
    "JobWorkReport": {
      "message": string;
      "challan": (string | null);
      "movements": (string)[];
      "doc": (string | null);
    };
    "JobWorkSettings": {
      "inputs_days": number;
      "capital_goods_days": number;
      "warn_days": number;
    };
    "JobWorkView": {
      "as_of": string;
      "currency": string;
      "company_gstin": string;
      "challans": (components["schemas"]["ChallanRow"])[];
      "stock": (components["schemas"]["StockAtJobWorker"])[];
      "deemed": (components["schemas"]["DeemedSupply"])[];
      "to_send": (components["schemas"]["OrderToSend"])[];
      "period": string;
      "period_start": string;
      "period_end": string;
      "itc04": (components["schemas"]["Itc04Row"])[];
      "value_out": number;
      "deemed_tax": number;
    };
    "JournalLine": {
      "account": string;
      "party": string;
      "location": string;
      "product": string;
      "production_order": string;
      "bank_account": (string | null);
      "debit": number;
      "credit": number;
    };
    "KeepRequest": {
      "base": components["schemas"]["Dataset"];
      "label": string;
      "chips": ((((((((((components["schemas"]["DemandChip"] | components["schemas"]["SupplierOutChip"]) | components["schemas"]["LeadTimeChip"]) | components["schemas"]["AddShiftChip"]) | components["schemas"]["LaneDelayChip"]) | components["schemas"]["MachineDownChip"]) | components["schemas"]["CustomerPriceChip"]) | components["schemas"]["SafetyDaysChip"]) | components["schemas"]["FxChip"]) | components["schemas"]["SupplierPriceChip"]))[];
      "parent"?: (string | null);
      "base_name"?: string;
    };
    "KeepResult": {
      "version": components["schemas"]["VersionMeta"];
      "base": (components["schemas"]["VersionMeta"] | null);
      "notes": (string)[];
    };
    "Kpi": {
      "id": string;
      "name": string;
      "definition": string;
      "source": string;
      "unit": ("ratio" | "days" | "money_per_unit" | "money" | "times");
      "direction": ("up" | "down" | "zero" | "none");
      "value": (number | null);
      "target": (number | null);
      "status": ("good" | "warning" | "critical" | "none");
      "numerator": number;
      "denominator": number;
      "n": number;
      "note": string;
      "breakdown_by": string;
      "breakdown": (components["schemas"]["KpiRow"])[];
      "trend": (components["schemas"]["KpiPoint"])[];
      "ageing": (components["schemas"]["KpiRow"])[];
    };
    "KpiPoint": {
      "as_of": string;
      "value": (number | null);
    };
    "KpiRow": {
      "label": string;
      "value": (number | null);
      "numerator": number;
      "denominator": number;
    };
    "Kpis": {
      "purchase_cost": number;
      "production_cost": number;
      "setup_cost": number;
      "ordering_cost": number;
      "transport_cost": number;
      "handling_cost": number;
      "holding_cost": number;
      "total_cost": number;
      "inventory_value_start": number;
      "inventory_value_end": number;
      "inventory_value_avg": number;
      "orders_make": number;
      "orders_buy": number;
      "orders_transfer": number;
      "independent_demand": number;
      "on_time_qty": number;
      "on_time_fill_rate": number;
      "max_utilization": number;
    };
    "LabourDay": {
      "resource": string;
      "date": string;
      "required": number;
      "available": number;
      "overload": boolean;
    };
    "LandedCostInput": {
      "kind": ("landed_cost");
      "service": string;
      "receipt": string;
      "actual_minor": number;
    };
    "LaneDelayChip": {
      "kind": ("lane_delay");
      "days": number;
      "location": (string | null);
    };
    "LaneMode": {
      "mode": components["schemas"]["TransportMode"];
      "transit_days": number;
      "transit_std_days": number;
      "cost_per_unit": number;
      "cost_per_kg": number;
      "cost_per_m3": number;
      "cost_per_shipment": number;
      "fixed_cost"?: number;
      "co2_kg_per_unit"?: number;
      "vehicle_capacity_kg"?: (number | null);
      "vehicle_capacity_m3"?: (number | null);
      "capacity_units_per_week"?: (number | null);
      "default": boolean;
    };
    "LateDemand": {
      "requirement": string;
      "location": string;
      "product": string;
      "kind": ("forecast" | "sales_order" | "dependent" | "transfer" | "expiry");
      "date": string;
      "qty": number;
      "late": number;
      "all_by": (string | null);
    };
    "LayerScore": {
      "layer": ("naive" | "statistical" | "adjusted" | "final");
      "label": string;
      "forecast": number;
      "wape": (number | null);
      "bias": (number | null);
      "value_add": (number | null);
    };
    "LeadTimeChip": {
      "kind": ("lead_time");
      "days": number;
      "supplier": (string | null);
    };
    "LeadTimeSpread": {
      "lines": number;
      "mean_days_late": number;
      "std_days": number;
      "basis": string;
    };
    "LegalEntity": {
      "id": string;
      "name": string;
      "tax_id": string;
      "region": string;
      "address": string;
      "invoice_prefix": string;
    };
    "Lever": {
      "what": string;
    };
    "ListChange": {
      "list": string;
      "added": number;
      "removed": number;
      "changed": number;
      "names": (string)[];
    };
    "MachineLoad": {
      "resource": string;
      "location": string;
      "crew": boolean;
      "weeks": (components["schemas"]["MachineWeek"])[];
      "weeks_over": number;
      "short_hours": number;
      "short_by": (string | null);
      "may_run_on": (string)[];
    };
    "MachineWeek": {
      "from": string;
      "to": string;
      "required_hours": number;
      "available_hours": number;
      "overtime_hours": number;
      "utilization": (number | null);
      "status": ("ok" | "over" | "blocked");
      "products": ({ "product": string; "qty": number; "hours": number })[];
    };
    "WeekLoad": {
      "ok": boolean;
      "machines": (components["schemas"]["MachineLoad"])[];
      "issues": (components["schemas"]["Issue"])[];
    };
    "LoadGroup": {
      "lane": string;
      "ship_from": string;
      "ship_to": string;
      "planned_on": string;
      "vehicles": (components["schemas"]["Vehicle"])[];
      "choices": (components["schemas"]["Choice"])[];
      "cost": number;
    };
    "Location": {
      "id": string;
      "name": string;
      "type": components["schemas"]["LocationType"];
      "region": string;
      "address": string;
      "tax_id": string;
      "entity"?: (string | null);
      "calendar"?: (string | null);
      "lat"?: (number | null);
      "lon"?: (number | null);
      "storage_capacity_m3"?: (number | null);
      "handling_cost_per_unit": number;
      "pick_pack_workdays": number;
      "loading_workdays": number;
    };
    "LocationProduct": {
      "location": string;
      "product": string;
      "mrp_controller": string;
      "procurement": components["schemas"]["ProcurementType"];
      "phantom": boolean;
      "float_before_workdays": number;
      "float_after_workdays": number;
      "strategy": components["schemas"]["Strategy"];
      "mrp_type": components["schemas"]["MrpType"];
      "advanced_planning"?: boolean;
      "on_hand": number;
      "order_stock"?: (components["schemas"]["OrderStock"])[];
      "unit_cost"?: (number | null);
      "cycle_count"?: (("A" | "B" | "C" | "none") | null);
      "lot_sizing": components["schemas"]["LotSizing"];
      "safety_stock"?: components["schemas"]["SafetyStockPolicy"];
      "safety_time_days": number;
      "reorder_point"?: (number | null);
      "max_stock"?: (number | null);
      "planning_time_fence_days": number;
      "firming_type": number;
      "demand_time_fence_days": number;
      "rescheduling_horizon_days"?: (number | null);
      "reschedule_out_tolerance_days"?: (number | null);
      "gr_processing_days": number;
      "consumption_backward_days": number;
      "consumption_forward_days": number;
      "holding_rate"?: (number | null);
      "ddmrp_buffer": boolean;
      "max_service_days"?: (number | null);
      "mrp_group"?: (string | null);
      "withdraw_from"?: (string | null);
      "direct_production": boolean;
      "discontinued_on"?: (string | null);
      "follow_up"?: (string | null);
    };
    "LocationValue": {
      "location": string;
      "type": string;
      "start": number;
      "end": number;
      "avg": number;
      "holding": number;
    };
    "LogEntry": {
      "at": string;
      "action": string;
      "detail": string;
    };
    "LogRow": {
      "seq": number;
      "revision": (number | null);
      "at": string;
      "user": string;
      "action": string;
      "summary": string;
      "changes": (components["schemas"]["ListChange"])[];
      "kept": boolean;
    };
    "LooseRow": {
      "product": string;
      "batch": (string | null);
      "stock_type": components["schemas"]["StockType"];
      "qty": number;
      "to_put_away": number;
    };
    "LotRow": {
      "batch": (string | null);
      "stock_type": string;
      "qty": number;
      "made_on": (string | null);
      "expires_on": (string | null);
      "expired": boolean;
    };
    "LotSizing": {
      "policy"?: (components["schemas"]["LotSizePolicy"] | null);
      "fixed_qty"?: (number | null);
      "periods"?: (number | null);
      "min_qty": number;
      "max_qty"?: (number | null);
      "rounding_qty"?: (number | null);
      "ordering_cost": number;
    };
    "MachineDownChip": {
      "kind": ("machine_down");
      "resource": string;
      "days": number;
      "start": (string | null);
    };
    "MailInput": {
      "kind": ("purchase_order" | "delivery_schedule" | "confirmation" | "invoice" | "credit_note" | "reminder" | "statement");
      "ref": string;
      "to": (string)[];
      "cc"?: (string)[];
      "subject": string;
      "text": string;
      "html"?: string;
    };
    "MailRow": {
      "seq": number;
      "at": string;
      "by": string;
      "kind": string;
      "ref": string;
      "to": (string)[];
      "cc": (string)[];
      "subject": string;
      "status": ("sending" | "sent" | "failed" | "unknown");
      "error": string;
      "attachment": string;
    };
    "MailSetup": {
      "mail": boolean;
      "sender": string;
      "timezone": string;
      "reminders": components["schemas"]["ReminderSettings"];
      "next_reminder": (string | null);
      "last_reminder": (string | null);
    };
    "Mapping": {
      "items": string;
      "each": string;
      "fields": Record<string, components["schemas"]["FieldMap"]>;
    };
    "MatchStatement": {
      "kind": ("match");
      "line": string;
      "targets": (components["schemas"]["BankCashRef"])[];
      "version": number;
    };
    "MatchSupplierStatement": {
      "kind": ("match_supplier_payment");
      "line": string;
      "target": components["schemas"]["SupplierCashRef"];
      "version": number;
    };
    "Me": {
      "user": components["schemas"]["User"];
      "companies": (components["schemas"]["CompanyMeta"])[];
      "invites": (components["schemas"]["PendingInvite"])[];
    };
    "Member": {
      "user_id": (string | null);
      "email": string;
      "name": string;
      "role": string;
      "since": string;
      "places": (string)[];
      "families": (string)[];
      "invite_link": (string | null);
    };
    "MemberChange": {
      "email": string;
      "role": ("owner" | "planner" | "viewer");
      "places": ((string)[] | null);
      "families": ((string)[] | null);
    };
    "MergeCompany": {
      "base": (Record<string, unknown> | null);
      "dataset": (Record<string, unknown> | null);
      "patch": (Record<string, unknown> | null);
      "base_revision": number;
      "clean_only": boolean;
      "choose": Record<string, ("mine" | "theirs")>;
      "preview": boolean;
    };
    "LeftOrder": {
      "kind": string;
      "product": string;
      "location": string;
      "order": string;
      "qty": number;
      "due": string;
      "theirs": ({ "order": string; "qty": number; "due": string })[];
      "line": Record<string, unknown>;
      "head": (Record<string, unknown> | null);
    };
    "MergeReport": {
      "mine": number;
      "theirs": number;
      "conflicts": (string)[];
      "renumbered": (string)[];
      "summary": string;
      "clashes": (components["schemas"]["Clash"])[];
      /** The orders for goods somebody else had ordered already: they are not ordered twice unless that is asked for. */
      "left_out": (components["schemas"]["LeftOrder"])[];
      "also": (string)[];
    };
    "MergeResult": {
      "meta": components["schemas"]["CompanyMeta"];
      "dataset": Record<string, unknown>;
      "report": components["schemas"]["MergeReport"];
      "merged_with": string;
      "saved": boolean;
      "held": (components["schemas"]["HeldChange"] | null);
    };
    "MessageAnswer": {
      "message": components["schemas"]["MessageRow"];
      "revision": number;
      "held": (string | null);
    };
    "MessageRow": {
      "seq": number;
      "at": string;
      "by": string;
      "direction": ("in" | "out");
      "kind": string;
      "message_id": string;
      "status": ("applied" | "partly" | "refused" | "unchanged" | "duplicate" | "sent" | "failed");
      "summary": string;
      "revision": (number | null);
      "source": string;
      "sample": string;
      "dry_run": boolean;
      "items": (components["schemas"]["ItemResult"])[];
    };
    "ModelInfo": {
      "id": components["schemas"]["ForecastModelId"];
      "label": string;
      "family": string;
      "description": string;
    };
    "ModelScore": {
      "model": components["schemas"]["ForecastModelId"];
      "label": string;
      "family": string;
      "eligible": boolean;
      "reason": string;
      "mae": (number | null);
      "rmse": (number | null);
      "mase": (number | null);
      "wape": (number | null);
      "bias": (number | null);
      "rank": (number | null);
    };
    "MonthFigures": {
      "month": string;
      "label": string;
      "share": number;
      "budget_qty": number;
      "budget_revenue": number;
      "demand_qty": number;
      "demand_revenue": number;
      "supply_qty": (number | null);
      "supply_revenue": (number | null);
      "supply_cost": (number | null);
      "supply_margin": (number | null);
      "stock_value": (number | null);
    };
    "MrpGroup": {
      "id": string;
      "name": string;
      "strategy"?: (components["schemas"]["Strategy"] | null);
      "lot_sizing"?: (components["schemas"]["LotSizing"] | null);
      "safety_time_days"?: (number | null);
      "planning_time_fence_days"?: (number | null);
      "firming_type"?: (number | null);
      "demand_time_fence_days"?: (number | null);
      "consumption_backward_days"?: (number | null);
      "consumption_forward_days"?: (number | null);
      "mrp_controller"?: (string | null);
      "rescheduling_horizon_days"?: (number | null);
      "reschedule_out_tolerance_days"?: (number | null);
    };
    "NetEdge": {
      "origin": string;
      "destination": string;
      "kind": string;
      "ids": (string)[];
      "products": ((string)[] | null);
      "modes": (string)[];
      "transit_days": (number | null);
    };
    "NetLocation": {
      "id": string;
      "name": string;
      "type": string;
      "region": string;
      "lat": (number | null);
      "lon": (number | null);
      "layer": number;
      "products": (string)[];
      "resources": (string)[];
      "production_sources": (string)[];
    };
    "NetNode": {
      "location": string;
      "product": string;
      "llc": (number | null);
      "options": (components["schemas"]["NetOption"])[];
    };
    "NetOption": {
      "kind": string;
      "source_id": string;
      "upstream": ([string, string])[];
    };
    "NetworkView": {
      "locations": (components["schemas"]["NetLocation"])[];
      "edges": (components["schemas"]["NetEdge"])[];
      "nodes": (components["schemas"]["NetNode"])[];
      "cycles": (([string, string])[])[];
    };
    "NewCompany": {
      "dataset": Record<string, unknown>;
      "note": string;
    };
    "NewCycle": {
      "month": string;
    };
    "NewKey": {
      "name": string;
      "role": ("planner" | "viewer");
    };
    "NewLink": {
      "supplier": string;
      "days": number;
    };
    "NodeBucket": {
      "bucket": number;
      "gross_independent": number;
      "gross_dependent": number;
      "expiring": number;
      "scheduled_receipts": number;
      "planned_receipts": number;
      "projected_on_hand": number;
      "safety_stock": number;
      "target_stock": number;
      "below_safety": number;
      "shortage": number;
      "holding_cost": number;
      "at_risk": number;
    };
    "NodeInput": {
      "location": string;
      "product": string;
    };
    "NodeInventory": {
      "location": string;
      "product": string;
      "role": ("stocking" | "no_stock" | "customer");
      "demand_facing": boolean;
      "upstream": (components["schemas"]["NodeRef"])[];
      "direct_mean_daily": number;
      "mean_daily": number;
      "sd_daily": number;
      "cv_weekly": number;
      "cv_source": ("policy" | "pooled" | "default" | "none");
      "lead_time_days": number;
      "lead_time_std_days": number;
      "cumulative_lead_time_days": number;
      "unit_value": number;
      "holding_rate": number;
      "service_level": number;
      "z": number;
      "current_method": string;
      "current_ss": number;
      "current_cost": number;
      "single_ss": number;
      "single_cost": number;
      "max_service_days": (number | null);
      "meio_inbound_days": number;
      "meio_service_days": number;
      "meio_net_days": number;
      "meio_ss": number;
      "meio_cost": number;
      "decision": ("buffer" | "pass_through" | "no_stock" | "customer");
    };
    "NodePlan": {
      "location": string;
      "product": string;
      "llc": number;
      "strategy": string;
      "mrp_type": string;
      "lot_policy": string;
      "unit_value": number;
      "value_basis": string;
      "on_hand": number;
      "safety_stock_method": string;
      "safety_stock_note": string;
      "lead_time_days": (number | null);
      "sources": (string)[];
      "buckets": (components["schemas"]["NodeBucket"])[];
      "order_ids": (string)[];
    };
    "NodeRef": {
      "location": string;
      "product": string;
    };
    "NoticeLine": {
      "order": string;
      "product": string;
      "qty": number;
      "batch"?: (string | null);
      "expires_on"?: (string | null);
    };
    "NoticeLineInput": {
      "order": string;
      "qty"?: (number | null);
      "batch"?: (string | null);
      "expires_on"?: (string | null);
    };
    "NpiRule": {
      "location": string;
      "product": string;
      "like_product": string;
      "like_location"?: (string | null);
      "scale": number;
      "launch_date": string;
      "ramp_periods": number;
      "cannibalisation": number;
    };
    "OneOffPoRequest": {
      "dataset": components["schemas"]["Dataset"];
      "source_id": string;
      "qty": number;
      "due_date"?: (string | null);
      "order_date"?: (string | null);
    };
    "OpenOrderRow": {
      "kind": string;
      "id": string;
      "location": string;
      "product": string;
      "counterparty": (string | null);
      "ordered": number;
      "delivered": number;
      "open": number;
      "in_transit": number;
      "due_date": string;
      "past_due": boolean;
      "reservations_open": number;
      "planned_as": (string | null);
    };
    "Operation": {
      "seq": number;
      "name": string;
      "resource"?: (string | null);
      "setup_hours": number;
      "run_hours_per_unit": number;
      "batch_qty"?: (number | null);
      "batch_hours": number;
      "labor_resource"?: (string | null);
      "labor_hours_per_unit": number;
      "queue_workdays": number;
      "parallel_units"?: (number | null);
      "scrap": number;
      "send_ahead_qty"?: (number | null);
      "alternatives"?: (string)[];
      "tools"?: (string)[];
      "subcontract"?: (components["schemas"]["Subcontract"] | null);
    };
    "OptimizerInfo": {
      "status": string;
      "seconds": number;
      "model_objective": (number | null);
      "model_bound": (number | null);
      "steps": number;
      "machines_changed": number;
      "kept": boolean;
      "note": string;
    };
    "OrderChange": {
      "kind": string;
      "id": string;
      "location": string;
      "product": string;
      "open_before": number;
      "open_after": number;
      "closed": boolean;
    };
    "OrderLineView": {
      "id": string;
      "product": string;
      "qty": number;
      "delivered": number;
      "invoiced": number;
      "returned": number;
      "open": number;
      "on_delivery": number;
      "date": string;
      "promised": (string | null);
      "planned"?: (string | null);
      "ship_from": (string | null);
      "price": (number | null);
      "list_price": (number | null);
      "discount": number;
      "value": (number | null);
      "closed": boolean;
      "cancelled": boolean;
    };
    "OrderLoad": {
      "order": string;
      "product": string;
      "firm": boolean;
      "hours": Record<string, number>;
    };
    "OrderPromise": {
      "order": string;
      "location": string;
      "product": string;
      "qty": number;
      "requested": string;
      "priority": number;
      "complete_delivery": boolean;
      "segment": (string | null);
      "strategy": (string | null);
      "lines": (components["schemas"]["ScheduleLine"])[];
      "confirmed": number;
      "on_time": number;
      "unconfirmed": number;
      "status": ("on_time" | "late" | "partial" | "unconfirmed");
      "allocation_capped": number;
      "held": boolean;
      "ctp": (components["schemas"]["CtpStep"])[];
      "previous": (components["schemas"]["ScheduleLine"])[];
      "change": ("new" | "kept" | "gained" | "lost" | "changed" | "unchanged");
      "at_risk": boolean;
      "reason": string;
      "price": (number | null);
      "value": (number | null);
      "why": (components["schemas"]["WhyStep"])[];
      "safe": (components["schemas"]["SafeView"] | null);
      "substitutes": (components["schemas"]["SubstituteOffer"])[];
      "shipped": number;
    };
    "OrderRow": {
      "order": string;
      "product": string;
      "product_name": string;
      "ship_from": string;
      "ship_to": string;
      "seller": string;
      "buyer": string;
      "due_date": string;
      "ordered": number;
      "shipped": number;
      "to_ship": number;
      "price": number;
      "basis": string;
      "value": number;
    };
    "OrderStock": {
      "order": string;
      "qty": number;
    };
    "OrderToSend": {
      "order": string;
      "product": string;
      "product_name": string;
      "location": string;
      "qty": number;
      "start": (string | null);
      "job_worker": (string | null);
      "job_worker_name": string;
      "charge": number;
      "parts": (Record<string, unknown>)[];
      "on_challans": (string)[];
    };
    "OrderView": {
      "id": string;
      "customer": string;
      "order_date": string;
      "customer_ref": string;
      "payment_terms": string;
      "quotation": (string | null);
      "credit_block": boolean;
      "credit_note": string;
      "confirmation_sent_on": (string | null);
      "lines": (components["schemas"]["OrderLineView"])[];
      "value": (number | null);
      "status": string;
      "header": boolean;
    };
    "OrderXmlRequest": {
      "dataset": components["schemas"]["Dataset"];
      "po": string;
    };
    "OrdersMessage": {
      "message_id": string;
      "orders": (components["schemas"]["ErpOrder"])[];
    };
    "OutAnswer": {
      "revision": number;
      "orders": (components["schemas"]["OutOrder"])[];
    };
    "OutLine": {
      "id": string;
      "item": number;
      "product": string;
      "qty": number;
      "open": number;
      "date": string;
      "price": (number | null);
      "cancelled": boolean;
    };
    "OutOrder": {
      "kind": ("purchase_order" | "production_order" | "transfer_order");
      "id": string;
      "version": string;
      "change": ("new" | "changed" | "taken" | "withdrawn");
      "erp_ref": string;
      "cancelled": boolean;
      "location": string;
      "supplier": (string | null);
      "supplier_name": (string | null);
      "order_date": (string | null);
      "currency": (string | null);
      "agreement": boolean;
      "sent_on": (string | null);
      "product": (string | null);
      "qty": (number | null);
      "start": (string | null);
      "due": (string | null);
      "source": (string | null);
      "lines": (components["schemas"]["OutLine"])[];
    };
    "OutsideActionRequest": {
      "dataset": components["schemas"]["Dataset"];
      "action": ("order" | "send_order" | "dispatch" | "reverse_dispatch" | "cancel_order" | "send_parts" | "back_processed" | "back_unused" | "write_off" | "cancel_challan");
      "id"?: (string | null);
      "customer"?: (string | null);
      "supplier"?: (string | null);
      "product"?: (string | null);
      "qty"?: (number | null);
      "wanted"?: (string | null);
      "price"?: (number | null);
      "cost"?: (number | null);
      "customer_ref"?: string;
      "production_order"?: (string | null);
      "parts"?: ((components["schemas"]["ChallanPartInput"])[] | null);
      "charge"?: (number | null);
      "vehicle"?: string;
      "reference"?: string;
      "final"?: boolean;
      "used"?: (Record<string, number> | null);
      "dispatch_number"?: (number | null);
      "note"?: string;
      "date"?: (string | null);
    };
    "OutsideActionResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "message": string;
      "id": (string | null);
    };
    "OutsideView": {
      "drop_ship": components["schemas"]["DropShipView"];
      "job_work": components["schemas"]["JobWorkView"];
    };
    "OvertimeUse": {
      "allowed": boolean;
      "used": boolean;
      "hours": Record<string, number>;
      "cost": number;
      "objective_without": number;
      "note": string;
    };
    "OwnerRequest": {
      "owner"?: string;
    };
    "OwnerRule": {
      "owner": string;
      "categories"?: (string)[];
      "locations"?: (string)[];
      "products"?: (string)[];
      "families"?: (string)[];
    };
    "Paging": {
      "mode": ("next" | "page" | "link");
      "next": string;
      "param": string;
      "max_pages": number;
    };
    "PartSupply": {
      "supply": string;
      "product": string;
      "available": number;
      "scheduled": boolean;
    };
    "PartsRequest": {
      "dataset": components["schemas"]["Dataset"];
      "order": string;
    };
    "PasswordChange": {
      "old": string;
      "new": string;
      "code": string;
    };
    "PayableRow": {
      "supplier": string;
      "name": string;
      "open": number;
      "overdue": number;
      "due_soon": number;
      "blocked": number;
      "not_invoiced": number;
      "next_due": (string | null);
      "terms": string;
      "kind": ("supplier" | "carrier");
      "company": string;
    };
    "PayablesView": {
      "invoices": (components["schemas"]["SupplierInvoiceView"])[];
      "carrier_bills": (components["schemas"]["CarrierBill"])[];
      "carrier_bank": components["schemas"]["CarrierBankView"];
      "to_invoice": (components["schemas"]["ToInvoice"])[];
      "payables": (components["schemas"]["PayableRow"])[];
      "contracts": (components["schemas"]["ContractView"])[];
      "returns": (components["schemas"]["SupplierReturnView"])[];
      "blocked": number;
      "open_value": number;
      "overdue_value": number;
      "not_invoiced_value": number;
    };
    "Payment": {
      "date": string;
      "amount": number;
      "reference": string;
      "discount": number;
      "fx_rate"?: (number | null);
    };
    "PaymentRouting": {
      "debtor": components["schemas"]["BankParty"];
      "creditor": components["schemas"]["BankParty"];
    };
    "PaymentTerms": {
      "id": string;
      "name": string;
      "net_days": number;
      "discount_days": number;
      "discount": number;
    };
    "Peg": {
      "supply_kind": ("on_hand" | "receipt" | "co_product" | "order" | "follow_up");
      "supply_id": string;
      "requirement_id": string;
      "qty": number;
    };
    "PendingInvite": {
      "company": string;
      "name": string;
      "role": string;
      "invited_by": string;
      "at": string;
    };
    "Period": {
      "start": string;
      "end": string;
      "label": string;
    };
    "PickFor": {
      "delivery": string;
      "order": string;
      "qty": number;
      "task": string;
      "status": string;
    };
    "PickList": {
      "wave": string;
      "location": string;
      "rows": (components["schemas"]["PickRow"])[];
      "done": boolean;
    };
    "PickRow": {
      "bin": (string | null);
      "walk": (number | null);
      "product": string;
      "name": string;
      "batch": (string | null);
      "qty": number;
      "picked": number;
      "tasks": (string)[];
      "deliveries": (components["schemas"]["PickFor"])[];
    };
    "PlacementApplied": {
      "changes": (components["schemas"]["PlacementChange"])[];
      "value_change": number;
    };
    "PlacementChange": {
      "location": string;
      "product": string;
      "method_before": string;
      "ss_before": number;
      "ss_after": number;
      "value_change": number;
    };
    "PlacementRequest": {
      "dataset": components["schemas"]["Dataset"];
      "keys"?: ((string)[] | null);
    };
    "PlacementResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "applied": components["schemas"]["PlacementApplied"];
    };
    "PlanException": {
      "code": string;
      "severity": ("error" | "warning" | "info");
      "message": string;
      "location": (string | null);
      "product": (string | null);
      "resource": (string | null);
      "order_id": (string | null);
      "date": (string | null);
      "qty": (number | null);
    };
    "PlanResult": {
      "ok": boolean;
      "currency": string;
      "carrying_rate": number;
      "buckets": (components["schemas"]["BucketOut"])[];
      "nodes": (components["schemas"]["NodePlan"])[];
      "orders": (components["schemas"]["PlannedOrder"])[];
      "requirements": (components["schemas"]["Requirement"])[];
      "receipts": (components["schemas"]["ScheduledReceiptOut"])[];
      "pegs": (components["schemas"]["Peg"])[];
      "resources": (components["schemas"]["ResourcePlan"])[];
      "exceptions": (components["schemas"]["PlanException"])[];
      "kpis": components["schemas"]["Kpis"];
      "issues": (components["schemas"]["Issue"])[];
      "firming_sha256": (string | null);
    };
    "PlanSummary": {
      "ok": boolean;
      "total_cost": number;
      "fill_rate": number;
      "orders": number;
      "inventory_value_avg": number;
      "max_utilization": number;
      "exceptions": number;
      "errors": number;
    };
    "PlanTrace": {
      "requirements": (components["schemas"]["Requirement"])[];
      "pegs": (components["schemas"]["Peg"])[];
    };
    "PlannedOrder": {
      "id": string;
      "kind": ("make" | "buy" | "transfer");
      "location": string;
      "product": string;
      "qty": number;
      /** Units to start so that `qty` good ones come out after scrap. */
      "start_qty": number;
      "source_id": string;
      "origin": (string | null);
      /** The day the need for it was found; `need_date` can move to the day of the run that takes it. */
      "made_for": string;
      "need_date": string;
      "start_date": string;
      "due_date": string;
      "available_date": string;
      "start_in_past": boolean;
      "wanted_start": (string | null);
      "fence_shifted": boolean;
      "convertible": boolean;
      "sales_order": (string | null);
      "unit_cost": number;
      "total_cost": number;
      "costs": Record<string, number>;
      "shipments": (number | null);
      "delay_days": number;
      "projected_available_date": (string | null);
      "parts"?: ({ "date": string; "qty": number }[] | null);
      "projected_on_time_qty": (number | null);
      "limited_by": (string | null);
      "limited_at": (string | null);
      "limited_until": (string | null);
      "lot_excess": number;
      "for_buffer": number;
      "for_lot_size": number;
      "capacity_shift_days": number;
      "step_resources": Record<number, string>;
      "overtime_hours": Record<string, number>;
      "open_later": (string)[];
    };
    "PoActionRequest": {
      "dataset": components["schemas"]["Dataset"];
      "action": ("approve" | "send" | "send_all" | "confirm" | "receive" | "change" | "cancel" | "create_agreement" | "enter_invoice" | "release_invoice" | "pay_invoice" | "reverse_invoice_payment" | "cancel_invoice" | "return_goods");
      "po"?: string;
      "lines"?: ((components["schemas"]["PoLineInput"])[] | null);
      "date"?: (string | null);
      "reference"?: string;
      "note"?: string;
      "by"?: string;
      "orders"?: ((string)[] | null);
      "supplier"?: (string | null);
      "location"?: (string | null);
      "product"?: (string | null);
      "valid_to"?: (string | null);
      "qty"?: (number | null);
      "tax"?: (number | null);
      "kind"?: ("invoice" | "credit_memo" | "subsequent_debit" | "subsequent_credit");
      "return_id"?: (string | null);
      "delivery_costs"?: number;
      "fx_rate"?: (number | null);
      "rate_checked"?: boolean;
      "amount"?: (number | null);
      "payment_number"?: (number | null);
      "bank_account"?: (string | null);
      "stock_type"?: (components["schemas"]["StockType"] | null);
      "replace"?: boolean;
    };
    "PoActionResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "report": components["schemas"]["ActionReport"];
    };
    "PoLine": {
      "id": string;
      "product": string;
      "ordered": number;
      "received": number;
      "open": number;
      "price": (number | null);
      "value": number;
      "due_date": string;
      "confirmed_date": (string | null);
      "confirmed_qty": (number | null);
      "expected_date": string;
      "status": string;
      "days_late": number;
      "closed": boolean;
      "last_receipt": (string | null);
      "source": (string | null);
      "confirmations": (components["schemas"]["ConfirmedDelivery"])[];
      "contract": (string | null);
      "invoiced": number;
      "returned": number;
    };
    "PoLineInput": {
      "id"?: string;
      "order"?: (string | null);
      "qty"?: (number | null);
      "date"?: (string | null);
      "price"?: (number | null);
      /** Why more than was ordered is kept. */
      "over_reason"?: (string | null);
      "final"?: boolean;
      "parts"?: ((components["schemas"]["ConfirmPart"])[] | null);
      "batch"?: (string | null);
      "expires_on"?: (string | null);
      "supplier_batch"?: (string | null);
      "serials"?: ((string)[] | null);
    };
    "PoView": {
      "id": string;
      "header": boolean;
      "supplier": (string | null);
      "location": string;
      "order_date": (string | null);
      "currency": string;
      "approved": boolean;
      "sent_on": (string | null);
      "vendor_reference": string;
      "note": string;
      "status": ("awaiting approval" | "to send" | "awaiting confirmation" | "confirmed" | "sent" | "partly received" | "received" | "closed");
      "value": number;
      "open_value": number;
      "lines": (components["schemas"]["PoLine"])[];
      "attention": (string)[];
      "kind": string;
      "approvals": (components["schemas"]["Approval"])[];
      "levels_needed": (string)[];
      "next_level": (string | null);
      "product": (string | null);
      "valid_to": (string | null);
      "target_qty": (number | null);
      "released_qty": number;
    };
    "PolicyApplyRequest": {
      "dataset": components["schemas"]["Dataset"];
      "keys": (string)[];
      "method"?: (("none" | "fixed" | "days_of_supply" | "service_level" | "fill_rate") | null);
      "service_level"?: ((number | ("suggested")) | null);
      "days"?: (number | null);
      "qty"?: (number | null);
      "review_period_days"?: (number | null);
      "review_from"?: (string | null);
      "rule"?: (("mrp" | "reorder_point") | null);
      "distribution"?: (("normal" | "gamma" | "poisson") | null);
      "reorder_point"?: (("suggested") | null);
    };
    "PolicyApplyResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "message": string;
    };
    "PolicyCell": {
      "cell": string;
      "rows": number;
      "safety_stock_value": number;
      "suggested": (number | null);
      "targets": (number)[];
      "orders": number;
      "served": number;
      "achieved": (number | null);
    };
    "PolicyRow": {
      "location": string;
      "product": string;
      "abc": string;
      "xyz": (string | null);
      "cv": (number | null);
      "cv_from": string;
      "usage_value": number;
      "rule": string;
      "rule_label": string;
      "lot": string;
      "order_qty": (number | null);
      "order_up_to": (number | null);
      "review_days": number;
      "next_review": (string | null);
      "method": string;
      "distribution": string;
      "exposure_cv": (number | null);
      "target": (number | null);
      "target_kind": string;
      "target_from": string;
      "suggested": (number | null);
      "mean_daily": number;
      "lead_time_days": number;
      "lead_time_std_days": number;
      "safety_stock": number;
      "safety_stock_value": number;
      "reorder_point": (number | null);
      "suggested_reorder_point": (number | null);
      "on_hand": number;
      "cover_days": (number | null);
      "orders": number;
      "served": number;
      "achieved": (number | null);
      "achieved_in": string;
      "achieved_of": number;
      "achieved_ok": number;
      "notes": (string)[];
    };
    "PolicyView": {
      "ok": boolean;
      "currency": string;
      "window_days": number;
      "issues": (components["schemas"]["Issue"])[];
      "rows": (components["schemas"]["PolicyRow"])[];
      "cells": (components["schemas"]["PolicyCell"])[];
      "safety_stock_value": number;
      "below_suggestion": number;
      "reorder_off": number;
      "short_of_target": number;
      "not_measured": number;
    };
    "PoolingRow": {
      "product": string;
      "locations": (string)[];
      "lead_time_days": number;
      "separate_ss": number;
      "pooled_ss": number;
      "saving_qty": number;
      "saving_value": number;
      "saving_pct": number;
      "unit_value": number;
    };
    "PortalActionRequest": {
      "dataset": components["schemas"]["Dataset"];
      "action": ("respond" | "dispatch" | "receive" | "cancel" | "message");
      "supplier"?: (string | null);
      "id"?: (string | null);
      "confirm"?: ((components["schemas"]["ConfirmLine"])[] | null);
      "lines"?: ((components["schemas"]["NoticeLineInput"])[] | null);
      "shipped_on"?: (string | null);
      "arrives_on"?: (string | null);
      "reference"?: string;
      "note"?: string;
      "date"?: (string | null);
      "xml"?: (string | null);
    };
    "PortalActionResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "message": string;
      "id": (string | null);
    };
    "PortalLine": {
      "order": string;
      "po": string;
      "product": string;
      "product_name": string;
      "their_part": string;
      "unit": string;
      "ordered": number;
      "received": number;
      "on_the_way": number;
      "open": number;
      "price": (number | null);
      "due_date": string;
      "confirmed_date": (string | null);
      "confirmed_qty": (number | null);
      "confirmations": (components["schemas"]["ConfirmedDelivery"])[];
      "deliver_to": string;
      "deliver_to_name": string;
      "status": string;
    };
    "PortalLink": {
      "id": string;
      "supplier": string;
      "supplier_name": string;
      "prefix": string;
      "created_by": string;
      "created_at": string;
      "expires_at": string;
      "last_used": (string | null);
      "uses": number;
      "revoked_at": (string | null);
      "status": string;
      "token": (string | null);
    };
    "PortalNotice": {
      "id": string;
      "reference": string;
      "shipped_on": string;
      "arrives_on": string;
      "lines": (components["schemas"]["NoticeLine"])[];
      "status": string;
    };
    "PortalReport": {
      "message": string;
      "id": (string | null);
    };
    "PortalView": {
      "company": string;
      "supplier": string;
      "supplier_name": string;
      "as_of": string;
      "currency": string;
      "lines": (components["schemas"]["PortalLine"])[];
      "notices": (components["schemas"]["PortalNotice"])[];
    };
    "PortalViewRequest": {
      "dataset": components["schemas"]["Dataset"];
      "supplier": string;
      "date"?: (string | null);
    };
    "PostRequest": {
      "dataset": components["schemas"]["Dataset"];
      "action": ("ship" | "receive" | "deliver" | "count" | "move" | "goods_in" | "goods_out" | "scrap" | "scrap_expired" | "reverse" | "shorten" | "count_doc" | "count_book" | "count_enter" | "count_post" | "count_cancel" | "cycle_count");
      "order"?: (string | null);
      "qty"?: (number | null);
      "date"?: (string | null);
      /** Why more than was ordered is kept. */
      "over_reason"?: (string | null);
      "final"?: boolean;
      "usage"?: ((components["schemas"]["UsageInput"])[] | null);
      "counts"?: ((components["schemas"]["CountInput"])[] | null);
      "ship_from"?: (string | null);
      "note"?: string;
      "batch"?: (string | null);
      "expires_on"?: (string | null);
      "supplier_batch"?: (string | null);
      "serials"?: ((string)[] | null);
      "stock_type"?: (components["schemas"]["StockType"] | null);
      "to_type"?: (components["schemas"]["StockType"] | null);
      "location"?: (string | null);
      "product"?: (string | null);
      "movement"?: (string | null);
      "doc"?: (string | null);
      "nodes"?: ((components["schemas"]["NodeInput"])[] | null);
      "block"?: boolean;
      "book_basis"?: ("frozen" | "at_count");
      "uncounted_zero"?: boolean;
      "review_reason"?: string;
      "classes"?: ((("A" | "B" | "C"))[] | null);
    };
    "PostingsMessage": {
      "message_id": string;
      "postings": (components["schemas"]["ErpPosting"])[];
    };
    "PriceDifference": {
      "date": string;
      "location": string;
      "product": string;
      "reference": (string | null);
      "amount": number;
      "why": string;
    };
    "PriceScale": {
      "from_qty": number;
      "price": number;
    };
    "Product": {
      "id": string;
      "name": string;
      "type": components["schemas"]["ProductType"];
      "base_uom": string;
      "conversions"?: (components["schemas"]["UomConversion"])[];
      "family": string;
      "weight_kg"?: (number | null);
      "volume_m3"?: (number | null);
      "barcode": string;
      "shelf_life_days"?: (number | null);
      "batches"?: (boolean | null);
      "inspect_on_receipt": boolean;
      "serial_numbers": boolean;
      "cold_chain": boolean;
      "whole_units"?: (boolean | null);
      "standard_cost"?: (number | null);
      "price_control"?: (components["schemas"]["PriceControl"] | null);
      "price"?: (number | null);
      "tax_rate"?: (number | null);
      "hsn": string;
      "setup_group"?: (string | null);
      "planning_material"?: (string | null);
      "planning_factor": number;
      "customer_wait_days"?: (number | null);
    };
    "ProductSourcing": {
      "location": string;
      "product": string;
      "sources": number;
      "suppliers": (string)[];
      "spent": number;
      "committed": number;
      "planned": number;
      "total": number;
      "single": boolean;
      "lead_time_days": (number | null);
      "on_time": (number | null);
    };
    "ProductionCostCommand": {
      "action": ("conversion" | "settle" | "reverse");
      "order": string;
      "reference": string;
      "amount_minor"?: (number | null);
      "posting"?: (string | null);
      "confirm_actuals": boolean;
    };
    "ProductionCostPosting": {
      "id": string;
      "order": string;
      "date": string;
      "location": string;
      "product": string;
      "entity": string;
      "kind": ("conversion" | "variance");
      "amount_minor": number;
      "reference": string;
      "reversal_of"?: (string | null);
    };
    "ProductionSource": {
      "id": string;
      "location": string;
      "product": string;
      "output_qty": number;
      "components"?: (components["schemas"]["BomItem"])[];
      "bom_alternatives"?: (components["schemas"]["BomAlternative"])[];
      "operations"?: (components["schemas"]["Operation"])[];
      "co_products"?: (components["schemas"]["CoProduct"])[];
      "assembly_scrap": number;
      "fixed_lead_time_workdays"?: (number | null);
      "min_lot": number;
      "max_lot"?: (number | null);
      "full_batches": boolean;
      "conversion_cost_per_unit": number;
      "priority": number;
      "quota"?: (number | null);
      "valid_from"?: (string | null);
      "valid_to"?: (string | null);
    };
    "ProductionUsageInput": {
      "location": string;
      "product": string;
      "qty": number;
    };
    "ProductionUsageRequest": {
      "dataset": components["schemas"]["Dataset"];
      "order": string;
      "qty"?: (number | null);
    };
    "ProductionWip": {
      "order": string;
      "location": string;
      "product": string;
      "company": string;
      "completed_on": (string | null);
      "balance_minor": number;
      "other_company_wip": boolean;
      "settlement": (string | null);
    };
    "Profile": {
      "id": string;
      "name": string;
      "what": string;
      "settings": Record<string, unknown>;
    };
    "PromiseCheckRequest": {
      "dataset": components["schemas"]["Dataset"];
      "order"?: (components["schemas"]["DemandRecord"] | null);
      "lines"?: (components["schemas"]["DemandRecord"])[];
    };
    "PromiseCommitRequest": {
      "dataset": components["schemas"]["Dataset"];
      "mode"?: ("entry" | "bop");
    };
    "PromiseCommitResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "result": components["schemas"]["PromiseResult"];
    };
    "PromiseKpis": {
      "orders": number;
      "qty": number;
      "on_time_qty": number;
      "confirmed_qty": number;
      "unconfirmed_qty": number;
      "on_time_orders": number;
      "value_unconfirmed": number;
      "unpriced_unconfirmed": number;
      "rlt_lines": number;
      "ctp_lines": number;
      "alternative_lines": number;
      "at_risk_orders": number;
    };
    "PromiseResult": {
      "ok": boolean;
      "mode": ("entry" | "bop" | "check");
      "origin": (string | null);
      "currency": string;
      "orders": (components["schemas"]["OrderPromise"])[];
      "nodes": (components["schemas"]["AtpNode"])[];
      "allocations": (components["schemas"]["AllocationUse"])[];
      "bop": (components["schemas"]["BopRow"])[];
      "kpis": components["schemas"]["PromiseKpis"];
      "checked": (components["schemas"]["OrderPromise"] | null);
      "checked_lines": (components["schemas"]["OrderPromise"])[];
      "breaks": ({ "order": string; "location": string; "product": string; "qty": number; "date": string; "reason": string })[];
      "issues": (components["schemas"]["Issue"])[];
    };
    "PromiseSettings": {
      "include_planned_orders": boolean;
      "quality_in_promise": boolean;
      "confirm_beyond_rlt": boolean;
      "alternative_locations": boolean;
      "ctp": boolean;
      "bop_segments"?: (components["schemas"]["BopSegment"])[];
    };
    "PromoteRequest": {
      "name"?: (string | null);
      "note"?: string;
    };
    "Proposal": {
      "kind": ("fix" | "scenario" | "open");
      "label": string;
      "key": string;
      "message": string;
      "protects": number;
      "costs": (number | null);
      "one_click": boolean;
      "why_not": string;
      "href": string;
      "chips": ((((((((((components["schemas"]["DemandChip"] | components["schemas"]["SupplierOutChip"]) | components["schemas"]["LeadTimeChip"]) | components["schemas"]["AddShiftChip"]) | components["schemas"]["LaneDelayChip"]) | components["schemas"]["MachineDownChip"]) | components["schemas"]["CustomerPriceChip"]) | components["schemas"]["SafetyDaysChip"]) | components["schemas"]["FxChip"]) | components["schemas"]["SupplierPriceChip"]))[];
      "name": string;
    };
    "ProposeSupplierPayment": {
      "kind": ("propose_supplier_payment");
      "account": string;
      "execute_on": string;
      "legs": (components["schemas"]["SupplierInstructionLeg"])[];
      "routing": components["schemas"]["PaymentRouting"];
    };
    "ProposedMove": {
      "product": string;
      "batch": (string | null);
      "qty": number;
      "from_bin": string;
      "to_bin": string;
    };
    "ProposedTask": {
      "product": string;
      "batch": (string | null);
      "stock_type": components["schemas"]["StockType"];
      "qty": number;
      "to_bin": string;
      "storage_type": string;
    };
    "PublicationPreview": {
      "base_revision": number;
      "plan_sha256": string;
      "receipts": (components["schemas"]["ReceiptChange"])[];
      "orders": (components["schemas"]["OrderPromise"])[];
      "exceptions": (string)[];
    };
    "PublicationRequest": {
      "base_revision": number;
      "plan_sha256": string;
    };
    "PurchaseContract": {
      "id": string;
      "supplier": string;
      "location"?: (string | null);
      "valid_from": string;
      "valid_to": string;
      "currency"?: (string | null);
      "target_value"?: (number | null);
      "lines": (components["schemas"]["ContractLine"])[];
      "supplier_reference": string;
      "note": string;
    };
    "PurchaseOrder": {
      "id": string;
      "kind": ("standard" | "scheduling_agreement");
      "supplier": string;
      "location": string;
      "order_date": string;
      "currency"?: (string | null);
      "fx_rate"?: (number | null);
      "approved": boolean;
      "sent_on"?: (string | null);
      "sent_before"?: ({ "on": string; "lines": { "id": string; "qty": number; "price": (number | null); "due_date": (string | null) }[] } | null);
      "vendor_reference": string;
      "note": string;
      "approvals"?: (components["schemas"]["Approval"])[];
      "product"?: (string | null);
      "valid_to"?: (string | null);
      "target_qty"?: (number | null);
      "erp_ref": string;
      "erp_sent": string;
      "erp_generation": string;
      "cancelled_lines"?: (components["schemas"]["ScheduledReceipt"])[];
    };
    "PurchaseValuationBasis": {
      "id": string;
      "supplier": string;
      "location": string;
      "product": string;
      "currency": string;
      "base": number;
      "duty": number;
      "freight": number;
      "handling": number;
    };
    "PurchasingSettings": {
      "approval_limit"?: (number | null);
      "release_window_days": number;
      "release_levels"?: (components["schemas"]["ReleaseLevel"])[];
      "processing_workdays": number;
      "price_tolerance": number;
      "amount_tolerance": number;
      "tax_rate": number;
    };
    "PurchasingSource": {
      "id": string;
      "supplier": string;
      "product": string;
      "location": string;
      "price": number;
      "currency"?: (string | null);
      "duty_rate": number;
      "ordering_cost": number;
      "moq": number;
      "rounding_qty"?: (number | null);
      "lead_time_days": number;
      "lead_time_std_days": number;
      "capacity_per_week"?: (number | null);
      "priority": number;
      "quota"?: (number | null);
      "valid_from"?: (string | null);
      "valid_to"?: (string | null);
      "price_scales"?: (components["schemas"]["PriceScale"])[];
      "fixed": boolean;
      "blocked": boolean;
      "vendor_material": string;
    };
    "PurchasingTotals": {
      "requisitions": number;
      "due_now": number;
      "due_now_value": number;
      "late_to_order": number;
      "open_orders": number;
      "open_value": number;
      "awaiting_approval": number;
      "to_send": number;
      "confirmations_overdue": number;
      "late_lines": number;
      "blocked_invoices": number;
      "payables_overdue": number;
      "to_invoice": number;
    };
    "PurchasingView": {
      "ok": boolean;
      "as_of": string;
      "currency": string;
      "approval_limit": (number | null);
      "totals": components["schemas"]["PurchasingTotals"];
      "requisitions": (components["schemas"]["Requisition"])[];
      "orders": (components["schemas"]["PoView"])[];
      "vendors": (components["schemas"]["VendorRow"])[];
      "payables": (components["schemas"]["PayablesView"] | null);
      "spend": (components["schemas"]["SpendView"] | null);
      "firming_sha256": (string | null);
    };
    "PutawayProposal": {
      "location": string;
      "tasks": (components["schemas"]["ProposedTask"])[];
      "notes": (string)[];
    };
    "PutawayRule": {
      "location": string;
      "product": string;
      "storage_types": (string)[];
    };
    "Quotation": {
      "id": string;
      "customer": string;
      "quote_date": string;
      "valid_to": string;
      "customer_ref": string;
      "payment_terms"?: (string | null);
      "lines": (components["schemas"]["QuoteLine"])[];
      "status": ("open" | "won" | "lost");
      "order"?: (string | null);
      "lost_reason": string;
      "note": string;
    };
    "QuotationView": {
      "id": string;
      "customer": string;
      "quote_date": string;
      "valid_to": string;
      "status": string;
      "value": number;
      "lines": number;
      "order": (string | null);
    };
    "QuoteLine": {
      "product": string;
      "qty": number;
      "date": string;
      "price": number;
      "list_price"?: (number | null);
    };
    "Reauth": {
      "password": string;
      "code": string;
    };
    "ReceiptChange": {
      "id": string;
      "before": string;
      "after": string;
      "before_quantity": number;
      "quantity": number;
      "previous_schedule": (components["schemas"]["ConfirmedDelivery"])[];
      "schedule": (components["schemas"]["ConfirmedDelivery"])[];
    };
    "Reconciliation": {
      "lines": (components["schemas"]["CostLine"])[];
      "total_plan": number;
      "total_served": number;
      "total_unabsorbed": number;
      "reconciled": boolean;
      "unabsorbed_reasons": Record<string, number>;
    };
    "RecordsMessage": {
      "message_id": string;
      "records": (Record<string, unknown>)[];
    };
    "RecoveryCodes": {
      "codes": (string)[];
    };
    "RefillBin": {
      "bin": string;
      "product": string;
      "level": number;
      "min_qty": number;
      "max_qty": number;
      "refill": number;
    };
    "RefillProposal": {
      "location": string;
      "bins": (components["schemas"]["RefillBin"])[];
      "moves": (components["schemas"]["ProposedMove"])[];
      "notes": (string)[];
    };
    "RefundBillInput": {
      "kind": ("refund_bill");
      "reference": string;
      "amount_minor": number;
      "bank_account"?: (string | null);
    };
    "RegisterBankAccount": {
      "id": string;
      "company": string;
      "starts_on": string;
      "opening_minor": number;
      "kind": ("register_account");
    };
    "RejectSupplierPayment": {
      "kind": ("reject_supplier_payment");
      "instruction": string;
      "xml": string;
    };
    "ReleaseLevel": {
      "name": string;
      "above": number;
      "approvers"?: (string)[];
    };
    "ReleaseMatchInput": {
      "kind": ("release_match");
      "cash_voucher": string;
      "account": string;
      "statement_line": string;
    };
    "ReleaseRequest": {
      "dataset": components["schemas"]["Dataset"];
      "keys"?: ((string)[] | null);
    };
    "ReleaseResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "release": components["schemas"]["ReleaseResult"];
    };
    "ReleaseResult": {
      "records": number;
      "series": number;
      "replaced": number;
      "cv_suggestions": (components["schemas"]["CvSuggestion"])[];
      "dropped": (components["schemas"]["DroppedSeries"])[];
      /** Forecasts typed by a planner inside the forecast window that the release replaced. */
      "typed_replaced": { location: string; product: string; records: number; qty: number }[];
      "made_to_order": (components["schemas"]["DroppedSeries"])[];
    };
    "ReleaseStatement": {
      "kind": ("release");
      "line": string;
      "version": number;
    };
    "ReminderSettings": {
      "on": boolean;
      "at": string;
      "weekdays"?: (number)[];
    };
    "ReopenRequest": {
      "note": string;
    };
    "Requirement": {
      "id": string;
      "location": string;
      "product": string;
      "date": string;
      "qty": number;
      "kind": ("forecast" | "sales_order" | "dependent" | "transfer" | "expiry");
      "parent_order": (string | null);
      "priority": number;
      "consumed_forecast": number;
      "past_due": boolean;
      "asked"?: (string | null);
      "parts"?: ({ "date": string; "qty": number }[] | null);
    };
    "Requisition": {
      "id": string;
      "location": string;
      "product": string;
      "qty": number;
      "need_date": string;
      "order_date": string;
      "due_date": string;
      "source_id": string;
      "supplier": string;
      "price": number;
      "currency": string;
      "value": number;
      "due_now": boolean;
      "late": boolean;
      "wanted_order_date": (string | null);
      /** What the quantity is made of and whom it serves; absent when the plan is not in reach. */
      "why"?: { stock: number; on_order: number; for_need: number; for_buffer: number; for_lot_size: number;
        lot_rule: { kind: "moq" | "rounding" | "min" | "fixed" | "period" | "other"; qty: number | null } | null;
        serves: { kind: "sales_order" | "forecast"; id: string; product: string; location: string; date: string; qty: number }[]; serves_count: number };
      "choices": (components["schemas"]["SourceChoice"])[];
      "open_later": (string)[];
      "contract": (string | null);
      "agreement": (string | null);
    };
    "RequisitionPick": {
      "id": string;
      "source_id": (string | null);
      "qty": (number | null);
    };
    "Reservation": {
      "location": string;
      "product": string;
      "date": string;
      "qty": number;
      "required_qty"?: (number | null);
    };
    "ResetLink": {
      "link": string;
      "expires_at": string;
      "mailed": boolean;
    };
    "ResetPassword": {
      "token": string;
      "password": string;
      "code": string;
    };
    "ResetRequest": {
      "email": string;
    };
    "Resource": {
      "id": string;
      "name": string;
      "location": string;
      "kind": components["schemas"]["ResourceKind"];
      "units": number;
      "shifts_per_day": number;
      "hours_per_shift": number;
      "shifts"?: (components["schemas"]["Shift"])[];
      "capacity_changes"?: (components["schemas"]["CapacityChange"])[];
      "efficiency": number;
      "calendar"?: (string | null);
      "cost_per_hour": number;
      "overtime_hours_per_day": number;
      "overtime_cost_per_hour": number;
      "finite": boolean;
    };
    "ResourceBucket": {
      "bucket": number;
      "asked_hours": number;
      "load_hours": number;
      "capacity_hours": number;
      "overtime_hours": number;
      "utilization": number;
    };
    "ResourceLine": {
      "resource": string;
      "location": string;
      "finite": boolean;
      "capacity": (number)[];
      "load": (number)[];
      "overtime": (number)[];
      "overtime_limit": (number)[];
      "utilization": (number)[];
      "shadow_price": (number)[];
      "valid_up": ((number | null))[];
      "valid_down": ((number | null))[];
    };
    "ResourcePlan": {
      "resource": string;
      "location": string;
      "kind": string;
      "finite": boolean;
      "buckets": (components["schemas"]["ResourceBucket"])[];
      "daily_load": Record<string, number>;
      "orders": (components["schemas"]["OrderLoad"])[];
    };
    "RestoreCompany": {
      "revision": number;
      "base_revision": number;
    };
    "RetryMail": {
      "acknowledge_possible_duplicate": boolean;
    };
    "ReturnOrder": {
      "id": string;
      "customer": string;
      "order"?: (string | null);
      "product": string;
      "qty": number;
      "price": number;
      "location": string;
      "reason": string;
      "created_on": string;
      "stock_type": components["schemas"]["StockType"];
      "batch"?: (string | null);
      "received_on"?: (string | null);
      "received_qty"?: (number | null);
      "movements"?: (string)[];
      "credit_note"?: (string | null);
      "note": string;
    };
    "ReturnSupplierStatement": {
      "kind": ("return_supplier_statement");
      "line": string;
      "original": string;
      "payments": (components["schemas"]["SupplierCashRef"])[];
      "reason": string;
    };
    "ReturnView": {
      "id": string;
      "customer": string;
      "product": string;
      "qty": number;
      "received_qty": (number | null);
      "status": string;
      "value": number;
      "order": (string | null);
      "credit_note": (string | null);
    };
    "ReverseBankCash": {
      "kind": ("reverse_cash");
      "line": string;
      "original": components["schemas"]["BankCashRef"];
      "late_reason": string;
    };
    "ReverseLandedInput": {
      "kind": ("reverse_landed");
      "reverses": number;
    };
    "ReversibleCash": {
      "order": string;
      "voucher": string;
      "company": string;
      "carrier": string;
      "date": string;
      "reference": string;
      "amount_minor": number;
      "bank_account": (string | null);
      "original_line": string;
      "original_bank_date": string;
      "eligible_from": string;
      "remaining_minor": number;
      "full_return_eligible": boolean;
      "source_trace_ids": (string)[];
    };
    "RollReport": {
      "ok": boolean;
      "from_date": string;
      "to_date": string;
      "stock": (components["schemas"]["StockChange"])[];
      "orders": (components["schemas"]["OrderChange"])[];
      "closed": (components["schemas"]["ClosedOrder"])[];
      "accuracy": (components["schemas"]["AccuracyRecord"])[];
      "forecast_dropped": number;
      "forecast_back"?: number;
      "forecast_regrown"?: number;
      "forecast_prorated": number;
      "history_added": number;
      "confirmations_trimmed": number;
      "warnings": (string)[];
      "firmed": (components["schemas"]["FirmedOrder"])[];
      "purchase_orders": (string)[];
    };
    "RollRequest": {
      "dataset": components["schemas"]["Dataset"];
      "as_of": string;
    };
    "RollResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "report": components["schemas"]["RollReport"];
    };
    "RolledWeek": {
      "start": string;
      "end": string;
      "forecast"?: ({ "location": string; "product": string; "date": string; "period_days": number; "qty": number; "was"?: components["schemas"]["DemandRecord"] })[];
      "waiting"?: (components["schemas"]["AccuracyRecord"])[];
    };
    "RuleInfo": {
      "code": string;
      "severity": string;
      "description": string;
    };
    "SafeView": {
      "reserved": number;
      "confirmed": number;
      "on_time": number;
      "status": ("on_time" | "late" | "partial" | "unconfirmed");
      "date": (string | null);
      "lines": (components["schemas"]["ScheduleLine"])[];
    };
    "SafetyDaysChip": {
      "kind": ("safety_days");
      "days": number;
      "products": (string)[];
    };
    "SafetyStockPolicy": {
      "method": components["schemas"]["SafetyStockMethod"];
      "qty"?: (number | null);
      "days"?: (number | null);
      "service_level"?: (number | null);
      "demand_cv"?: (number | null);
      "lead_time_std_days"?: (number | null);
      "underage_cost"?: (number | null);
      "overage_cost"?: (number | null);
      "review_period_days": number;
      "review_from"?: (string | null);
      "distribution": ("normal" | "gamma" | "poisson");
    };
    "SalesActionRequest": {
      "dataset": components["schemas"]["Dataset"];
      "action": ("create_order" | "add_lines" | "release_credit" | "send_confirmation" | "cancel_order" | "create_quotation" | "win_quotation" | "lose_quotation" | "create_deliveries" | "pick" | "pack" | "issue" | "proof" | "cancel_delivery" | "create_invoices" | "pay" | "cancel_invoice" | "create_return" | "receive_return" | "credit_return" | "remind");
      "id"?: (string | null);
      "customer"?: (string | null);
      "lines"?: ((components["schemas"]["SalesLineInput"])[] | null);
      "date"?: (string | null);
      "customer_ref"?: string;
      "payment_terms"?: (string | null);
      "single_delivery"?: boolean;
      "note"?: string;
      "reason"?: string;
      "by"?: string;
      "valid_to"?: (string | null);
      "packages"?: (number | null);
      "gross_kg"?: (number | null);
      "amount"?: (number | null);
      "reference"?: string;
      "orders"?: ((string)[] | null);
      "product"?: (string | null);
      "qty"?: (number | null);
      "order"?: (string | null);
      "location"?: (string | null);
      "stock_type"?: (components["schemas"]["StockType"] | null);
      "batch"?: (string | null);
    };
    "SalesActionResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "report": components["schemas"]["SalesReport"];
    };
    "SalesHistory": {
      "location": string;
      "product": string;
      "date": string;
      "qty": number;
      "price"?: (number | null);
      "promo": boolean;
      "lost_qty": number;
      "stockout": boolean;
      "period_days"?: (number | null);
      "from_journal": boolean;
    };
    "SalesPace": {
      "up_to": (string | null);
      "spread": ("day" | "week" | "month");
      "week_start": (string | null);
      "week_end": (string | null);
      "week_over": boolean;
      "week_sold": number;
      "week_forecast": (number | null);
      "weeks_now": number;
      "weeks_before": number;
      "weeks": (string)[];
      "stock_on": (string | null);
      "rows": (components["schemas"]["SalesPaceRow"])[];
    };
    "SalesPaceRow": {
      "location": string;
      "product": string;
      "customers": number;
      "week_sold": number;
      "week_forecast": (number | null);
      "pace": number;
      "pace_before": (number | null);
      "change": (number | null);
      "trend": ("up" | "down" | "steady" | "new" | "stopped" | "restarted" | "unsold" | "unknown");
      "stock": (number | null);
      "made_to_order": boolean;
      "days_left": (number | null);
      "runs_out_on": (string | null);
      "next_in": ({ "date": string; "qty": number; "late": boolean } | null);
      "gap": boolean;
      "lost": number;
      "was_out": boolean;
      "weeks": ({ "sold": (number | null); "forecast": (number | null) })[];
    };
    "SalesLineInput": {
      "order"?: (string | null);
      "product"?: (string | null);
      "qty"?: (number | null);
      "date"?: (string | null);
      "price"?: (number | null);
      "priority"?: (number | null);
      "complete_delivery"?: (boolean | null);
      "picked"?: (number | null);
      "received"?: (number | null);
      "batch"?: (string | null);
      "ship_from"?: (string | null);
    };
    "SalesOrder": {
      "id": string;
      "customer": string;
      "order_date": string;
      "customer_ref": string;
      "payment_terms"?: (string | null);
      "quotation"?: (string | null);
      "single_delivery": boolean;
      "credit_block": boolean;
      "credit_note": string;
      "confirmation_sent_on"?: (string | null);
      "note": string;
      "erp_ref": string;
    };
    "SalesOrderChange": {
      "qty": (number | null);
      "date": (string | null);
      "priority": (number | null);
      "price": (number | null);
      "complete_delivery": (boolean | null);
      "customer_ref": (string | null);
    };
    "SalesOrderReport": {
      "ok": boolean;
      "order": string;
      "message": string;
      "promise": (components["schemas"]["OrderPromise"] | null);
      "firmed": (components["schemas"]["FirmedOrder"])[];
    };
    "SalesOrderRequest": {
      "dataset": components["schemas"]["Dataset"];
      "action": ("accept" | "change" | "sooner" | "cancel" | "substitute");
      "order"?: (components["schemas"]["DemandRecord"] | null);
      "id"?: (string | null);
      "changes"?: (components["schemas"]["SalesOrderChange"] | null);
      "date"?: (string | null);
      "reason"?: string;
      "product"?: (string | null);
      "qty"?: (number | null);
    };
    "SalesOrderResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "report": components["schemas"]["SalesOrderReport"];
    };
    "SalesReport": {
      "ok": boolean;
      "message": string;
      "documents": (string)[];
      "movements": (string)[];
      "promises": (components["schemas"]["OrderPromise"])[];
      "firmed": (components["schemas"]["FirmedOrder"])[];
      "credit_block": boolean;
    };
    "SalesSettings": {
      "payment_terms"?: (string | null);
      "tax_rate": number;
      "tax_split": ("none" | "gst");
      "credit_check": boolean;
      "quotation_days": number;
      "delivery_days": number;
      "delivery_check": boolean;
      "reminder_days"?: (number)[];
    };
    "SalesView": {
      "currency": string;
      "as_of": string;
      "orders": (components["schemas"]["OrderView"])[];
      "quotations": (components["schemas"]["QuotationView"])[];
      "deliveries": (components["schemas"]["DeliveryView"])[];
      "invoices": (components["schemas"]["InvoiceView"])[];
      "returns": (components["schemas"]["ReturnView"])[];
      "to_deliver": (components["schemas"]["ToDeliver"])[];
      "to_bill": (components["schemas"]["ToBill"])[];
      "customers": (components["schemas"]["CustomerRow"])[];
    };
    "SaveBaseRequest": {
      "dataset": components["schemas"]["Dataset"];
      "name": string;
      "note"?: string;
    };
    "SaveCompany": {
      "dataset": (Record<string, unknown> | null);
      "patch": (Record<string, unknown> | null);
      "base_revision": number;
      "note": string;
    };
    "SaveReport": {
      "meta": components["schemas"]["CompanyMeta"];
      "saved": boolean;
      "summary": string;
      "own": boolean;
      "held": (components["schemas"]["HeldChange"] | null);
      "dataset": (Record<string, unknown> | null);
    };
    "ScenarioIn": {
      "label": string;
      "chips"?: ((((((((((components["schemas"]["DemandChip"] | components["schemas"]["SupplierOutChip"]) | components["schemas"]["LeadTimeChip"]) | components["schemas"]["AddShiftChip"]) | components["schemas"]["LaneDelayChip"]) | components["schemas"]["MachineDownChip"]) | components["schemas"]["CustomerPriceChip"]) | components["schemas"]["SafetyDaysChip"]) | components["schemas"]["FxChip"]) | components["schemas"]["SupplierPriceChip"]))[];
      "dataset"?: (components["schemas"]["Dataset"] | null);
      "version"?: (string | null);
    };
    "ScenarioInfo": {
      "id": string;
      "title": string;
      "company": string;
      "story": string;
      "proves": (string)[];
      "stages": (string)[];
      "found": (string)[];
      "generated": boolean;
    };
    "ScenarioOut": {
      "label": string;
      "ok": boolean;
      "levers": (components["schemas"]["Lever"])[];
      "total_cost": number;
      "service": number;
      "inventory_value_avg": number;
      "capacity_peak": number;
      "late_units": number;
      "late_revenue": number;
      "sales_value": number;
      "orders": number;
      "errors": number;
      "at_risk": (number)[];
      "expected_service": (number | null);
      "cost_delta": (number | null);
      "service_delta": (number | null);
      "inventory_delta": (number | null);
      "late_units_delta": (number | null);
      "sales_delta": (number | null);
      "cost_per_service_point": (number | null);
      "verdict": string;
      "note": string;
    };
    "ScenarioReport": {
      "id": string;
      "title": string;
      "client": string;
      "ok": boolean;
      "passed": number;
      "failed": number;
      "seconds": number;
      "steps": (components["schemas"]["StepReport"])[];
    };
    "ScheduleApplyRequest": {
      "dataset": components["schemas"]["Dataset"];
      "sequence"?: (Record<string, (string)[]> | null);
      "hold"?: (Record<string, number> | null);
      "as_run"?: (components["schemas"]["ScheduleResult"]["as_run"] | null);
      "ids"?: ((string)[] | null);
    };
    "ScheduleApplyResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "report": components["schemas"]["ApplyReport"];
    };
    "ScheduleCatalogue": {
      "heuristics": (components["schemas"]["Heuristic"])[];
      "profiles": (components["schemas"]["Profile"])[];
    };
    "ScheduleComparison": {
      "ok": boolean;
      "weights": Record<string, number>;
      "rows": (components["schemas"]["CompareRow"])[];
      "issues": (components["schemas"]["Issue"])[];
    };
    "ScheduleKpis": {
      "orders": number;
      "operations": number;
      "late_orders": number;
      "late_qty": number;
      "waiting_for_parts": number;
      "tardiness_hours": number;
      "earliness_hours": number;
      "max_lateness_hours": number;
      "setup_hours": number;
      "changeovers": number;
      "makespan_hours": number;
      "objective": number;
    };
    "ScheduleLine": {
      "ship_from": string;
      "ship_date": string;
      "date": string;
      "qty": number;
      "method": ("atp" | "rlt" | "ctp");
      "on_time": boolean;
      "goods_issue": (string | null);
    };
    "ScheduleRequest": {
      "dataset": components["schemas"]["Dataset"];
      "sequence"?: (Record<string, (string)[]> | null);
      "hold"?: (Record<string, number> | null);
      "as_run"?: (components["schemas"]["ScheduleResult"]["as_run"] | null);
    };
    "ScheduleResource": {
      "id": string;
      "name": string;
      "kind": string;
      "units": number;
      "finite": boolean;
      "efficiency": number;
      "windows": ((number)[])[];
      "busy_hours": number;
      "setup_hours": number;
      "available_hours": number;
      "utilization": number;
      "changeovers": number;
      "sequence": (string)[];
    };
    "ScheduleResult": {
      "ok": boolean;
      "origin": (string | null);
      "span_hours": number;
      "day_start_hour": number;
      "ops": (components["schemas"]["ScheduledOp"])[];
      "orders": (components["schemas"]["ScheduledOrder"])[];
      "resources": (components["schemas"]["ScheduleResource"])[];
      "labour": (components["schemas"]["LabourDay"])[];
      "baseline": components["schemas"]["ScheduleKpis"];
      "kpis": components["schemas"]["ScheduleKpis"];
      "search": components["schemas"]["SearchInfo"];
      "profile": string;
      "holds": Record<string, number>;
      "violations": (string)[];
      "beyond_horizon": number;
      "as_run": { order: string[]; early: string[]; backward: boolean; overtime: boolean; plan?: boolean; moved?: boolean };
      "without_routing": number;
      "overtime": components["schemas"]["OvertimeUse"];
      "issues": (components["schemas"]["Issue"])[];
    };
    "ScheduleSettings": {
      "day_start_hour": number;
      "minor_setup_factor": number;
      "tardiness_weight": number;
      "setup_weight": number;
      "earliness_weight": number;
      "makespan_weight": number;
      "profile": string;
      "backward_buffer_days": number;
      "frozen_days": number;
      "overtime": boolean;
      "time_limit_seconds": number;
    };
    "ScheduledOp": {
      "id": string;
      "key": string;
      "order": string;
      "seq": number;
      "sub": number;
      "product": string;
      "group": string;
      "resource": string;
      "unit": number;
      "qty": number;
      "setup_start": number;
      "run_start": number;
      "end": number;
      "setup_hours": number;
      "run_hours": number;
      "setup_from": (string | null);
      "late": boolean;
      "machines": (string)[];
    };
    "ScheduledOrder": {
      "id": string;
      /** The firm order this is a later run of: it is worked in more than one go, because a part of it comes later. */
      "run_of"?: string;
      "location": string;
      "product": string;
      "group": string;
      "qty": number;
      "release": number;
      "due": number;
      "completion": number;
      "lateness_hours": number;
      "tardy": boolean;
      "late_qty": number;
      "baseline_completion": number;
      "mrp_start_date": string;
      "mrp_due_date": string;
      "firm": boolean;
      "parts_ready": number;
      "held_for_parts": number;
      "parts_from": (components["schemas"]["PartSupply"])[];
      "made_from": (string)[];
      "missing_parts": (string)[];
      "finish_date": (string | null);
      "available_date": (string | null);
      "days_late": number;
      "frozen": boolean;
      "hold": (number | null);
    };
    "ScheduledReceipt": {
      "id": string;
      "kind": components["schemas"]["ReceiptKind"];
      "location": string;
      "product": string;
      "qty": number;
      "ordered_qty"?: (number | null);
      "delivery_target_qty"?: (number | null);
      "due_date": string;
      "start_date"?: (string | null);
      "start_hour"?: (number | null);
      "step_hours"?: Record<number, (number)[]>;
      "source"?: (string | null);
      "reservations"?: (components["schemas"]["Reservation"])[];
      "original_reservations"?: (components["schemas"]["Reservation"])[];
      "step_resources"?: Record<number, string>;
      "scheduled"?: boolean;
      "po"?: (string | null);
      "sales_order"?: (string | null);
      "planned_as"?: (string | null);
      "planned_due"?: (string | null);
      "planned_nth"?: (number | null);
      "planned_for"?: (string | null);
      "price"?: (number | null);
      "confirmed_date"?: (string | null);
      "confirmed_qty"?: (number | null);
      "confirmations"?: (components["schemas"]["ConfirmedDelivery"])[];
      "contract"?: (string | null);
      "batch"?: (string | null);
      "erp_ref"?: string;
      "erp_sent"?: string;
      "erp_generation"?: string;
    };
    "ScheduledReceiptOut": {
      "id": string;
      "kind": string;
      "location": string;
      "product": string;
      "qty": number;
      "date": string;
      "parts"?: ({ "date": string; "qty": number }[] | null);
    };
    "SearchInfo": {
      "mode": ("plan" | "rule" | "manual" | "optimized");
      "start_rule": string;
      "moves_tried": number;
      "moves_accepted": number;
      "passes": number;
      "seconds": number;
      "stopped": ("converged" | "time_limit" | "off");
      "trace": (number)[];
      "optimizer": (components["schemas"]["OptimizerInfo"] | null);
    };
    "SecondStep": {
      "ticket": string;
      "code": string;
    };
    "Segment": {
      "abc": ("A" | "B" | "C");
      "xyz": ("X" | "Y" | "Z");
      "pattern": ("smooth" | "erratic" | "intermittent" | "lumpy" | "none");
      "lifecycle": ("new" | "mature" | "inactive" | "npi");
      "revenue": number;
      "revenue_share": number;
      "adi": (number | null);
      "cv2": (number | null);
      "error_cv": (number | null);
      "suggested_service_level": number;
    };
    "Sent": {
      "ok": boolean;
      "mail": boolean;
    };
    "Series": {
      "key": string;
      "location": string;
      "product": string;
      "segment": components["schemas"]["Segment"];
      "history": (components["schemas"]["HistoryPoint"])[];
      "leaderboard": (components["schemas"]["ModelScore"])[];
      "champion": (components["schemas"]["ForecastModelId"] | null);
      "champion_label": string;
      "fva": (number | null);
      "backtest": (components["schemas"]["BacktestPoint"])[];
      "forecast": (components["schemas"]["ForecastPoint"])[];
      "lifts": Record<string, number>;
      "sigma_one_step": (number | null);
      "demand_cv_weekly": (number | null);
      /** What the forecast took the history to mean, in plain words. */
      "basis": string;
      "notes": (string)[];
      "feature_importance"?: { feature: string; label: string; importance: number }[];
      "ml_summary"?: { best_ml_model: string | null; best_ml_label: string | null; best_ml_wape: number | null; best_stat_model: string | null; best_stat_label: string | null; best_stat_wape: number | null; ml_lift_pts: number | null; stack_weights: { model: string; label: string; weight: number }[] };
    };
    "ServeRow": {
      "location": string;
      "location_type": string;
      "region": string;
      "product": string;
      "demand": number;
      "served": number;
      "price": (number | null);
      "revenue": number;
      "costs": Record<string, number>;
      "plan_cost": number;
      "total_cost": number;
      "cost_per_unit": number;
      "margin": (number | null);
      "margin_pct": (number | null);
    };
    "Session": {
      "token": string;
      "user": components["schemas"]["User"];
      "expires_at": string;
      "csrf": (string | null);
      "second_step": string;
    };
    "SetAside": {
      "collection": string;
      "index": number;
      "object_type": string;
      "object_id": string;
      "label": string;
      "field": (string | null);
      "reason": string;
      "rule"?: boolean;
    };
    "Settings": {
      "company_name": string;
      "company_address": string;
      "company_tax_id": string;
      "company_region": string;
      "currency": string;
      "planning_start": string;
      "horizon_days": number;
      "bucket": components["schemas"]["BucketSize"];
      "week_start": number;
      "fx_rates": Record<string, number>;
      "wacc": number;
      "holding_spread": number;
      "default_service_level": number;
      "timezone"?: (string | null);
      "default_calendar"?: (string | null);
      "capacity_constrained": boolean;
      "default_lot_policy": components["schemas"]["LotSizePolicy"];
      "default_lot_periods": number;
      "capacity_overtime": boolean;
      "run_reserve_days"?: number;
      "working_day_fences": boolean;
      "rescheduling_horizon_days": number;
      "reschedule_out_tolerance_days": number;
    };
    "SetupAction": {
      "label": string;
      "route": (string)[];
    };
    "SetupItem": {
      "step": string;
      "status": ("done" | "todo" | "check" | "info");
      "text": string;
      "action"?: (components["schemas"]["SetupAction"] | null);
    };
    "Shift": {
      "name": string;
      "start": string;
      "end": string;
      "break_minutes": number;
      "break_start"?: (string | null);
      "weekdays"?: ((number)[] | null);
    };
    "ShipmentRow": {
      "movement": string;
      "date": string;
      "order": string;
      "product": string;
      "product_name": string;
      "ship_from": string;
      "ship_to": string;
      "seller": string;
      "buyer": string;
      "crossing": string;
      "qty": number;
      "cost": number;
      "price": number;
      "basis": string;
      "amount": number;
      "margin": number;
      "billed_qty": number;
      "due_qty": number;
      "invoices": (string)[];
    };
    "ShippingNotice": {
      "id": string;
      "supplier": string;
      "reference": string;
      "shipped_on": string;
      "arrives_on": string;
      "lines": (components["schemas"]["NoticeLine"])[];
      "source": ("portal" | "message" | "entered");
      "received_on"?: (string | null);
      "cancelled": boolean;
      "note": string;
    };
    "ShortOrder": {
      "order": string;
      "product": string;
      "part": string;
      "location": string;
      "needs": number;
      "available": number;
      "can_make": number;
      "qty": number;
      "starts": (string | null);
      "complete_on": (string | null);
    };
    "SignIn": {
      "email": string;
      "password": string;
    };
    "SignRequest": {
      "dataset": components["schemas"]["Dataset"];
      "note"?: string;
    };
    "SignUp": {
      "email": string;
      "name": string;
      "password": string;
    };
    "SolverInfo": {
      "status": string;
      "objective": number;
      "variables": number;
      "constraints": number;
      "seconds": number;
      "message": string;
    };
    "SolverStats": {
      "status": string;
      "rows": number;
      "columns": number;
      "iterations": number;
      "seconds": number;
    };
    "SopBucket": {
      "index": number;
      "start": string;
      "end": string;
      "label": string;
      "days": number;
    };
    "SopKpis": {
      "demand": number;
      "sales": number;
      "lost": number;
      "backlog_end": number;
      "fill_rate": number;
      "on_time_rate": number;
      "max_utilization": number;
    };
    "SopRelease": {
      "nodes": number;
      "records": number;
      "replaced": number;
      "constrained_qty": number;
      "unconstrained_qty": number;
      "target_nodes": number;
    };
    "SopReleaseResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "release": components["schemas"]["SopRelease"];
    };
    "SopResult": {
      "ok": boolean;
      "mode": components["schemas"]["SopMode"];
      "currency": string;
      "carrying_rate": number;
      "buckets": (components["schemas"]["SopBucket"])[];
      "demand": (components["schemas"]["DemandLine"])[];
      "supply": (components["schemas"]["SupplyLine"])[];
      "flows": (components["schemas"]["Flow"])[];
      "resources": (components["schemas"]["ResourceLine"])[];
      "binding": (components["schemas"]["Binding"])[];
      "economics": (components["schemas"]["Economics"] | null);
      "money": (components["schemas"]["BucketMoney"])[];
      "kpis": (components["schemas"]["SopKpis"] | null);
      "solver": (components["schemas"]["SolverStats"] | null);
      "notes": (string)[];
      "issues": (components["schemas"]["Issue"])[];
    };
    "SopSettings": {
      "mode": components["schemas"]["SopMode"];
      "bucket": components["schemas"]["BucketSize"];
      "backlog_rate_per_day": number;
      "lost_sale_rate": number;
      "ss_shortfall_rate_per_day": number;
      "horizon_months"?: (number | null);
      "allow_overtime": boolean;
      "demand_factor": number;
      "capacity_factor": number;
      "capacity_add_hours_per_week": Record<string, number>;
    };
    "SourceChoice": {
      "source_id": string;
      "supplier": string;
      "price": number;
      "currency": string;
      "value": number;
      "qty": number;
      "lead_time_days": number;
      "arrives": string;
      "days_late": number;
      "fixed": boolean;
      "assigned": boolean;
      "blocked": string;
      "contract": (string | null);
    };
    "SpendView": {
      "currency": string;
      "since": string;
      "total": number;
      "spent": number;
      "committed": number;
      "planned": number;
      "top_supplier": (string | null);
      "top_share": number;
      "single_products": number;
      "products": number;
      "single_share": number;
      "suppliers": (components["schemas"]["SupplierSpend"])[];
      "sourcing": (components["schemas"]["ProductSourcing"])[];
      "notes": (string)[];
    };
    "SsoLink": {
      "url": string;
    };
    "Step": {
      "text": string;
      "cites": (components["schemas"]["Cite"])[];
    };
    "StepReport": {
      "n": number;
      "title": string;
      "stage": string;
      "call": string;
      "narrative": string;
      "checks": (components["schemas"]["Check"])[];
      "error": (string | null);
      "seconds": number;
    };
    "StockAtJobWorker": {
      "job_worker": string;
      "job_worker_name": string;
      "product": string;
      "product_name": string;
      "unit": string;
      "qty": number;
      "value": number;
      "challans": (string)[];
      "first_due": string;
    };
    "StockChange": {
      "location": string;
      "product": string;
      "before": number;
      "after": number;
    };
    "StockMessage": {
      "message_id": string;
      "as_of"?: (string | null);
      "stock": (components["schemas"]["ErpStock"])[];
    };
    "StockRow": {
      "location": string;
      "product": string;
      "master_on_hand": number;
      "movement_stock": (number | null);
      "difference": number;
      "movements": number;
      "last_date": (string | null);
      "by_type": Record<string, number>;
      "negative_on": (string | null);
      "opening_from_setup": boolean;
      "unrestricted": number;
      "quality": number;
      "blocked": number;
      "expired": number;
      "lots": (components["schemas"]["LotRow"])[];
      "serials": (string)[];
      "in_transit": number;
      "held": Record<string, number>;
      "planning_stock": (number | null);
      "counting": (string | null);
    };
    "StockTarget": {
      "location": string;
      "product": string;
      "date": string;
      "qty": number;
      "source": string;
    };
    "StorageType": {
      "location": string;
      "id": string;
      "name": string;
      "putaway": components["schemas"]["Putaway"];
      "mixed": boolean;
      "picking": boolean;
      "bins_per_product"?: (number | null);
      "sequence": number;
    };
    "StrategyAdvice": {
      "product": string;
      "sold_at": string;
      "kept_at": (string | null);
      "set_at": (string | null);
      "made": boolean;
      "strategy": string;
      "wait_days": (number | null);
      "from_stock_days": number;
      "assemble_days": (number | null);
      "scratch_days": number;
      "advised": (("MTO" | "ATO" | "MTS_CONSUME") | null);
      "fits": (boolean | null);
      "reason": string;
    };
    "StrategyAdvisor": {
      "rows": (components["schemas"]["StrategyAdvice"])[];
      "notes": (string)[];
    };
    "Subcontract": {
      "supplier": string;
      "workdays": number;
      "cost_per_unit": number;
    };
    "SubstituteOffer": {
      "product": string;
      "qty": number;
      "ship_from": (string)[];
      "price": (number | null);
      "own_price": (number | null);
      "note": string;
    };
    "Substitution": {
      "product": string;
      "substitute": string;
      "customers"?: (string)[];
      "valid_from"?: (string | null);
      "valid_to"?: (string | null);
      "note": string;
    };
    "Summary": {
      "series": number;
      "wape": (number | null);
      "bias": (number | null);
      "fva": (number | null);
      "champions": Record<string, number>;
      "abc": Record<string, number>;
      "patterns": Record<string, number>;
      "total_final": number;
      "total_high": number;
    };
    "SupplierAnswer": {
      "message": string;
      "id": (string | null);
      "view": components["schemas"]["SupplierView"];
    };
    "SupplierBankCash": {
      "invoice": string;
      "payment_number": number;
      "voucher": string;
      "supplier": string;
      "date": string;
      "reference": string;
      "amount_minor": number;
      "bank_account": (string | null);
      "company": string;
    };
    "SupplierCashRef": {
      "invoice": string;
      "payment_number": number;
    };
    "SupplierClearing": {
      "postings": (components["schemas"]["SupplierCashRef"])[];
      "reason": string;
      "instruction"?: (string | null);
      "return_of"?: (string | null);
    };
    "SupplierDebitSource": {
      "included_fee_minor"?: (number | null);
      "unresolved_charges": boolean;
    };
    "SupplierDispatch": {
      "lines": (components["schemas"]["NoticeLineInput"])[];
      "shipped_on": (string | null);
      "arrives_on": (string | null);
      "reference": string;
      "note": string;
    };
    "SupplierInstructionLeg": {
      "invoice": string;
      "amount_minor": number;
    };
    "SupplierInstructionRejection": {
      "date": string;
      "by": string;
      "message": string;
      "reason": string;
      "file_sha256": string;
    };
    "SupplierInvoice": {
      "id": string;
      "kind": ("invoice" | "credit_memo" | "subsequent_debit" | "subsequent_credit");
      "supplier": string;
      "reference": string;
      "date": string;
      "due_date": string;
      "booked_on"?: (string | null);
      "booked_after"?: (string | null);
      "discount_date"?: (string | null);
      "discount": number;
      "currency"?: (string | null);
      "fx_rate"?: (number | null);
      "entity"?: (string | null);
      "lines": (components["schemas"]["SupplierInvoiceLine"])[];
      "delivery_costs": number;
      "tax": number;
      "blocks"?: (string)[];
      "released_by": string;
      "entered_by": string;
      "released_on"?: (string | null);
      "payments"?: (components["schemas"]["SupplierPayment"])[];
      "return_id"?: (string | null);
      "cancelled": boolean;
      "cancelled_on"?: (string | null);
      "cancelled_entry"?: ({ movement: string; invoice: string; no: number } | null);
      "note": string;
    };
    "SupplierInvoiceAllocation": {
      "invoice": string;
      "invoice_minor": number;
      "bank_minor": number;
    };
    "SupplierInvoiceLine": {
      "order": string;
      "product": string;
      "qty": number;
      "price": number;
    };
    "SupplierInvoiceView": {
      "id": string;
      "kind": string;
      "supplier": string;
      "reference": string;
      "date": string;
      "due_date": string;
      "discount_date": (string | null);
      "discount": number;
      "currency": string;
      "fx_rate": number;
      "net": number;
      "delivery_costs": number;
      "tax": number;
      "total": number;
      "settled": number;
      "open": number;
      "status": ("blocked" | "released" | "to pay" | "paid" | "cancelled" | "credit open" | "credited");
      "blocks": (string)[];
      "still": (string)[];
      "released_by": string;
      "released_on": (string | null);
      "days_overdue": number;
      "lines": (components["schemas"]["InvoiceLineView"])[];
      "payments": (components["schemas"]["SupplierPayment"])[];
      "return_id": (string | null);
      "note": string;
    };
    "SupplierOutChip": {
      "kind": ("supplier_out");
      "supplier": string;
    };
    "SupplierPayment": {
      "date": string;
      "amount": number;
      "reference": string;
      "discount": number;
      "fx_rate"?: (number | null);
      "bank_account"?: (string | null);
      "statement_cash"?: (components["schemas"]["SupplierStatementCash"] | null);
      "reverses"?: (number | null);
      "reason"?: (string | null);
    };
    "SupplierPaymentFile": {
      "filename": string;
      "sha256": string;
      "xml": string;
    };
    "SupplierPaymentInstruction": {
      "id": string;
      "account": string;
      "supplier": string;
      "currency": string;
      "execute_on": string;
      "proposed_on": string;
      "proposed_by": string;
      "routing_sha256": string;
      "legs": (components["schemas"]["SupplierInstructionLeg"])[];
      "approved_on"?: (string | null);
      "approved_by": string;
      "cancelled_on"?: (string | null);
      "cancelled_by": string;
      "statement_line"?: (string | null);
      "rejection"?: (components["schemas"]["SupplierInstructionRejection"] | null);
    };
    "SupplierPriceChip": {
      "kind": ("supplier_price");
      "pct": number;
      "supplier": (string | null);
      "products": (string)[];
    };
    "SupplierRespond": {
      "lines": (components["schemas"]["ConfirmLine"])[];
      "reference": string;
    };
    "SupplierReturn": {
      "id": string;
      "supplier": string;
      "order": string;
      "product": string;
      "location": string;
      "qty": number;
      "date": string;
      "reason": string;
      "stock_type": components["schemas"]["StockType"];
      "batch"?: (string | null);
      "replace": boolean;
      "movement"?: (string | null);
      /** Units of it that had come on top of the order. */
      "extra"?: number;
      "credit_memo"?: (string | null);
    };
    "SupplierReturnView": {
      "id": string;
      "supplier": string;
      "order": string;
      "product": string;
      "location": string;
      "qty": number;
      "date": string;
      "reason": string;
      "replace": boolean;
      "stock_type": string;
      "batch": (string | null);
      "status": ("to credit" | "credited" | "replacement due" | "replaced");
      "credit_memo": (string | null);
    };
    "SupplierSpend": {
      "supplier": string;
      "spent": number;
      "committed": number;
      "planned": number;
      "total": number;
      "share": number;
      "abc": string;
      "products": number;
      "sole_for": number;
      "on_time": (number | null);
    };
    "SupplierStatementCash": {
      "line": string;
      "bank_minor": number;
      "instruction"?: (string | null);
    };
    "SupplierView": {
      "company": string;
      "supplier": string;
      "supplier_name": string;
      "as_of": string;
      "currency": string;
      "lines": (components["schemas"]["PortalLine"])[];
      "notices": (components["schemas"]["PortalNotice"])[];
      "link": string;
      "expires_at": string;
    };
    "SupplyLine": {
      "location": string;
      "product": string;
      "role": ("stocking" | "customer");
      "make": (number)[];
      "buy": (number)[];
      "transfer_in": (number)[];
      "transfer_out": (number)[];
      "consumed": (number)[];
      "inventory": (number)[];
      "ss_target": number;
      "ss_shortfall": (number)[];
      "unit_value": number;
    };
    "SweepPoint": {
      "label": string;
      "ok": boolean;
      "levers": (components["schemas"]["Lever"])[];
      "total_cost": number;
      "service": number;
      "inventory_value_avg": number;
      "capacity_peak": number;
      "late_units": number;
      "late_revenue": number;
      "sales_value": number;
      "orders": number;
      "errors": number;
      "at_risk": (number)[];
      "expected_service": (number | null);
      "cost_delta": (number | null);
      "service_delta": (number | null);
      "inventory_delta": (number | null);
      "late_units_delta": (number | null);
      "sales_delta": (number | null);
      "cost_per_service_point": (number | null);
      "verdict": string;
      "note": string;
      "value": number;
      "step_cost_per_point": (number | null);
      "frontier": boolean;
    };
    "SweepRequest": {
      "base": components["schemas"]["Dataset"];
      "chip": (((((((((components["schemas"]["DemandChip"] | components["schemas"]["SupplierOutChip"]) | components["schemas"]["LeadTimeChip"]) | components["schemas"]["AddShiftChip"]) | components["schemas"]["LaneDelayChip"]) | components["schemas"]["MachineDownChip"]) | components["schemas"]["CustomerPriceChip"]) | components["schemas"]["SafetyDaysChip"]) | components["schemas"]["FxChip"]) | components["schemas"]["SupplierPriceChip"]);
      "values": (number)[];
    };
    "SweepResult": {
      "currency": string;
      "kind": string;
      "field": string;
      "lever": boolean;
      "baseline": components["schemas"]["ScenarioOut"];
      "points": (components["schemas"]["SweepPoint"])[];
      "periods": (components["schemas"]["Period"])[];
      "read": (string)[];
    };
    "TaxPart": {
      "name": string;
      "rate": number;
      "base": number;
      "amount": number;
    };
    "ThirdPartyOrder": {
      "id": string;
      "customer": string;
      "product": string;
      "qty": number;
      "date": string;
      "price": number;
      "supplier": string;
      "cost": number;
      "currency"?: (string | null);
      "customer_ref": string;
      "ordered_on": string;
      "sent_on"?: (string | null);
      "shipments"?: (components["schemas"]["DropShipment"])[];
      "cancelled": boolean;
      "note": string;
    };
    "ThirdPartyRow": {
      "id": string;
      "customer": string;
      "customer_name": string;
      "product": string;
      "product_name": string;
      "supplier": string;
      "supplier_name": string;
      "qty": number;
      "date": string;
      "price": number;
      "cost": number;
      "currency": string;
      "margin": (number | null);
      "ordered_on": string;
      "sent_on": (string | null);
      "shipped": number;
      "billed": number;
      "supplier_invoiced": number;
      "status": string;
      "late": boolean;
      "shipments": (components["schemas"]["DropShipment"])[];
      "customer_ref": string;
      "note": string;
    };
    "ToBill": {
      "order": string;
      "customer": string;
      "product": string;
      "qty": number;
      "price": (number | null);
      "value": (number | null);
      "delivered_on": string;
      "movements": (string)[];
    };
    "ToDeliver": {
      "order": string;
      "header": string;
      "customer": string;
      "product": string;
      "qty": number;
      "ship_from": (string | null);
      "ship_date": string;
      "planned"?: (string | null);
      "credit_block": boolean;
      "available": (number | null);
    };
    "ToInvoice": {
      "order": string;
      "po": (string | null);
      "supplier": string;
      "product": string;
      "location": string;
      "received": number;
      "invoiced": number;
      "qty": number;
      "price": (number | null);
      "value": number;
      "currency": string;
      "last_receipt": (string | null);
    };
    "Totals": {
      "stocking_nodes": number;
      "buffers_placed": number;
      "ddmrp_positions": number;
      "current_ss_value": number;
      "single_ss_value": number;
      "meio_ss_value": number;
      "current_cost": number;
      "single_cost": number;
      "meio_cost": number;
      "saving_vs_single": number;
      "saving_vs_current": number;
    };
    "TowerResult": {
      /** Who follows a problem up, its age and what is closed can't be read now: the list is what the plan shows alone. */
      "records_away"?: boolean;
      "ok": boolean;
      "company": string;
      "as_of": string;
      "kpis": (components["schemas"]["Kpi"])[];
      "worklist": (components["schemas"]["WorkItem"])[];
      "cleared": (components["schemas"]["WorkItem"])[];
      "inbox": (string)[];
      "money_at_risk": number;
      "data_quality": (components["schemas"]["DataQualityRow"])[];
      "notes": (string)[];
      "issues": (components["schemas"]["Issue"])[];
    };
    "TowerSettings": {
      "default_owner": string;
      "owners"?: (components["schemas"]["OwnerRule"])[];
      "sla_days": Record<string, number>;
      "targets": Record<string, number>;
      "kpi_window_days": number;
      "excess_cover_days": number;
      "slow_moving_days": number;
      "bias_alert": number;
      "late_revenue_factor": number;
    };
    "TraceRequest": {
      "dataset": components["schemas"]["Dataset"];
      "order"?: (string | null);
      "location"?: (string | null);
      "product"?: (string | null);
    };
    "Tracking": {
      "location": string;
      "product": string;
      "periods": number;
      "forecast": number;
      "actual": number;
      "rsfe": number;
      "mad": number;
      "signal": number;
      "biased": boolean;
      "direction": ("over" | "under" | "");
    };
    "TransferPrice": {
      "id": string;
      "seller"?: (string | null);
      "buyer"?: (string | null);
      "product"?: (string | null);
      "method": ("cost_plus" | "fixed" | "resale_minus");
      "markup": number;
      "price"?: (number | null);
      "valid_from"?: (string | null);
    };
    "TransportActionRequest": {
      "dataset": components["schemas"]["Dataset"];
      "action": ("plan" | "tender" | "accept" | "reject" | "ship" | "settle" | "credit" | "pay_bill" | "bill_event" | "cancel");
      "order"?: (string | null);
      "lanes"?: ((string)[] | null);
      "billed"?: (number | null);
      "bill"?: string;
      "credit_of"?: (string | null);
      "reason"?: string;
      "voucher"?: (string | null);
      "amount"?: (number | null);
      "reference"?: string;
      "bank_account"?: (string | null);
      "event"?: ((((((components["schemas"]["AdjustBillInput"] | components["schemas"]["RefundBillInput"]) | components["schemas"]["BankMatchInput"]) | components["schemas"]["ReleaseMatchInput"]) | components["schemas"]["LandedCostInput"]) | components["schemas"]["ReverseLandedInput"]) | null);
      "date"?: (string | null);
    };
    "TransportActionResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "report": components["schemas"]["TransportReport"];
    };
    "TransportLane": {
      "id": string;
      "origin": string;
      "destination": string;
      "products"?: ((string)[] | null);
      "modes": (components["schemas"]["LaneMode"])[];
      "priority": number;
      "quota"?: (number | null);
      "transport_planning_workdays": number;
      "decided_by"?: "guess" | "answer" | null;
    };
    "TransportReport": {
      "message": string;
      "orders": (string)[];
      "documents": (string)[];
      "movements": (string)[];
    };
    "TransportSettings": {
      "window_days": number;
      "horizon_days": number;
      "low_fill": number;
    };
    "TransportView": {
      "as_of": string;
      "currency": string;
      "groups": (components["schemas"]["LoadGroup"])[];
      "unplanned": (components["schemas"]["Unplanned"])[];
      "orders": (components["schemas"]["FreightRow"])[];
      "carriers": (components["schemas"]["CarrierRow"])[];
      "planned_cost": number;
      "billed": number;
      "difference": number;
      "notes": (string)[];
    };
    "Tried": {
      "messages": (components["schemas"]["MessageRow"])[];
      "columns": (string)[];
      "rows": (Record<string, unknown>)[];
    };
    "TryInput": {
      "job": components["schemas"]["JobInput"];
      "content"?: (string | null);
      "id"?: (string | null);
    };
    "TwoStepCode": {
      "code": string;
    };
    "TwoStepKey": {
      "secret": string;
      "grouped": string;
      "uri": string;
    };
    "TwoStepSetting": {
      "required": boolean;
    };
    "TwoStepState": {
      "on": boolean;
      "recovery_left": number;
      "password": boolean;
    };
    "Unbooked": {
      "needed": boolean;
      "movements": number;
      "stock": number;
      "orders": number;
      "accuracy_weeks": number;
      "history_days": number;
      "closed": number;
    };
    "Unplanned": {
      "kind": string;
      "id": string;
      "why": string;
    };
    "UomConversion": {
      "uom": string;
      "factor": number;
    };
    "UsageInput": {
      "product": string;
      "qty": number;
    };
    "User": {
      "id": string;
      "email": string;
      "name": string;
      "verified": boolean;
      "two_step": boolean;
    };
    "ValidationResult": {
      "issues": (components["schemas"]["Issue"])[];
      "blocking": boolean;
      "set_aside": (components["schemas"]["SetAside"])[];
      "setup": (components["schemas"]["SetupItem"])[];
    };
    "ValuationEntry": {
      "date": string;
      "location": string;
      "product": string;
      "what": string;
      "reference": (string | null);
      "qty": number;
      "amount": number;
      "price_before": (number | null);
      "price_after": (number | null);
    };
    "ValuationRow": {
      "location": string;
      "entity": string;
      "product": string;
      "control": components["schemas"]["PriceControl"];
      "qty": number;
      "value": number;
      "price": (number | null);
      "standard": number;
      "changes": number;
    };
    "ValuationView": {
      "as_of": string;
      "currency": string;
      "control": components["schemas"]["PriceControl"];
      "rows": (components["schemas"]["ValuationRow"])[];
      "entries": (components["schemas"]["ValuationEntry"])[];
      "differences": (components["schemas"]["PriceDifference"])[];
      "total_value": number;
      "total_differences": number;
      "cost_of_sales": number;
      "count_differences": number;
      "scrapped": number;
      "books": string;
      "intercompany_sales": number;
      "intercompany_cost": number;
      "in_transit": number;
      "notes": (string)[];
    };
    "ValueAdd": {
      "period": ("week" | "month");
      "lag": number;
      "measured_to": (string | null);
      "measured": number;
      "waiting": number;
      "total": components["schemas"]["ValueAddGroup"];
      "families": (components["schemas"]["ValueAddGroup"])[];
      "planners": (components["schemas"]["ValueAddGroup"])[];
      "periods": (components["schemas"]["ValueAddPeriod"])[];
      "costly": (components["schemas"]["CostlyOverride"])[];
      "tracking": (components["schemas"]["Tracking"])[];
      "tracking_limit": number;
      "biased": number;
      "notes": (string)[];
    };
    "ValueAddGroup": {
      "key": string;
      "label": string;
      "periods": number;
      "actual": number;
      "layers": (components["schemas"]["LayerScore"])[];
      "overrides": number;
      "improved": number;
    };
    "ValueAddPeriod": {
      "start": string;
      "label": string;
      "actual": number;
      "statistical_wape": (number | null);
      "final_wape": (number | null);
    };
    "ValueBucket": {
      "bucket": number;
      "label": string;
      "start": string;
      "days": number;
      "value": number;
      "by_type": Record<string, number>;
    };
    "Vehicle": {
      "lane": string;
      "ship_from": string;
      "ship_to": string;
      "mode": components["schemas"]["TransportMode"];
      "carrier": (string | null);
      "planned_on": string;
      "deliveries": (string)[];
      "transfers": (string)[];
      "purchases": (string)[];
      "weight_kg": number;
      "volume_m3": number;
      "capacity_kg": (number | null);
      "capacity_m3": (number | null);
      "fill": (number | null);
      "cost": number;
      "over": boolean;
      "early": (string)[];
      "late": (string)[];
      "unweighed": (string)[];
      "weights": Record<string, number>;
      "units": Record<string, number>;
    };
    "Vendor": {
      "supplier": string;
      "contact": string;
      "email": string;
      "phone": string;
      "currency"?: (string | null);
      "payment_terms_days": number;
      "incoterms": string;
      "blocked": boolean;
      "block_reason": string;
      "confirmation_required": boolean;
      "confirmation_days": number;
      "over_delivery_tolerance"?: (number | null);
      "under_delivery_tolerance": number;
      "min_order_value": number;
      "payment_terms"?: (string | null);
      "tax_rate"?: (number | null);
    };
    "VendorRow": {
      "supplier": string;
      "name": string;
      "has_record": boolean;
      "blocked": boolean;
      "block_reason": string;
      "confirmation_required": boolean;
      "payment_terms_days": number;
      "terms": string;
      "currency": string;
      "open_lines": number;
      "open_value": number;
      "closed_lines": number;
      "on_time": (number | null);
      "in_full": (number | null);
      "avg_days_late": (number | null);
      "confirmed_late": number;
      "received_lines": number;
      "returned_lines": number;
      "last_delivery": (string | null);
      "info_records": (components["schemas"]["InfoRecord"])[];
    };
    "VersionDoc": {
      "meta": components["schemas"]["VersionMeta"];
      "dataset": components["schemas"]["Dataset"];
      "log": (components["schemas"]["LogEntry"])[];
    };
    "VersionMeta": {
      "id": string;
      "name": string;
      "kind": string;
      "parent_id": (string | null);
      "status": string;
      "note": string;
      "created_at": string;
      "updated_at": string;
      "planning_start": string;
      "sha256": string;
      "size": number;
      "company": string;
    };
    "Voucher": {
      "number": string;
      "date": string;
      "company": string;
      "type": string;
      "document": string;
      "narration": string;
      "lines": (components["schemas"]["JournalLine"])[];
      "currency_digits": number;
    };
    "WarehouseActionRequest": {
      "dataset": components["schemas"]["Dataset"];
      "action": ("putaway" | "refill" | "wave" | "confirm" | "cancel" | "move");
      "location"?: (string | null);
      "deliveries"?: ((string)[] | null);
      "task"?: (string | null);
      "qty"?: (number | null);
      "bin"?: (string | null);
      "product"?: (string | null);
      "from_bin"?: (string | null);
      "to_bin"?: (string | null);
      "batch"?: (string | null);
      "stock_type"?: components["schemas"]["StockType"];
      "date"?: (string | null);
      "by"?: string;
    };
    "WarehouseActionResponse": {
      "dataset": (components["schemas"]["Dataset"] | null);
      "patch": (Record<string, unknown> | null);
      "report": components["schemas"]["WarehouseReport"];
      "picks": (components["schemas"]["PickList"] | null);
    };
    "WarehouseReport": {
      "message": string;
      "tasks": (string)[];
      "wave": (string | null);
      "movements": (string)[];
      "next_task": (string | null);
    };
    "WarehouseTask": {
      "id": string;
      "location": string;
      "kind": components["schemas"]["TaskKind"];
      "product": string;
      "batch"?: (string | null);
      "stock_type": components["schemas"]["StockType"];
      "qty": number;
      "from_bin"?: (string | null);
      "to_bin"?: (string | null);
      "wave"?: (string | null);
      "delivery"?: (string | null);
      "order"?: (string | null);
      "created_on": string;
      "status": string;
      "done_qty"?: (number | null);
      "done_on"?: (string | null);
      "done_by": string;
      "movements"?: (string)[];
      "note": string;
    };
    "WarehouseView": {
      "location": string;
      "on": string;
      "bins": (components["schemas"]["BinRow"])[];
      "loose": (components["schemas"]["LooseRow"])[];
      "tasks_open": number;
      "notes": (string)[];
    };
    "Wave": {
      "id": string;
      "location": string;
      "created_on": string;
      "deliveries": (string)[];
      "note": string;
    };
    "WhatIfRequest": {
      "base": components["schemas"]["Dataset"];
      "scenarios": (components["schemas"]["ScenarioIn"])[];
    };
    "WhatIfResult": {
      "currency": string;
      "scenarios": (components["schemas"]["ScenarioOut"])[];
      "periods": (components["schemas"]["Period"])[];
      "best_service": string;
      "lowest_cost": string;
    };
    "WhyStep": {
      "kind": ("asked" | "stock" | "receipt" | "planned" | "component" | "ctp" | "rlt" | "handling" | "ship");
      "date": (string | null);
      "location": string;
      "product": string;
      "ref": string;
      "qty": number;
      "note": string;
    };
    "WorkItem": {
      "id": string;
      "key": string;
      "code": string;
      "category": string;
      "severity": ("error" | "warning" | "info");
      "message": string;
      "location": (string | null);
      "product": (string | null);
      "resource": (string | null);
      "order_id": (string | null);
      "date": (string | null);
      "qty": (number | null);
      "owner": string;
      "owner_source": ("rule" | "default" | "manual");
      "status": ("open" | "acknowledged" | "resolved" | "cleared");
      "first_seen": string;
      "last_seen": string;
      "resolved_on": (string | null);
      "age_days": number;
      "sla_days": (number | null);
      "breached": boolean;
      "reopened": number;
      "note": string;
      "money_at_risk": number;
      "adds": number;
      "money_basis": string;
      "customer": (string | null);
      "action": (components["schemas"]["InboxAction"] | null);
    };
    "WorkItemEntry": {
      "at": string;
      "action": string;
      "detail": string;
    };
    "WorkItemUpdate": {
      "owner": (string | null);
      "status": (("open" | "acknowledged" | "resolved") | null);
      "note": (string | null);
      "sla_days": Record<string, number>;
    };
    "YieldRow": {
      "source": string;
      "location": string;
      "product": string;
      "part": string;
      "orders": number;
      "made": number;
      "planned": number;
      "used": number;
      "scrap_now": number;
      "scrap_measured": number;
      "change": boolean;
    };
    "ScenarioIn-Input": {
      "label": string;
      "chips"?: ((((((((((components["schemas"]["DemandChip"] | components["schemas"]["SupplierOutChip"]) | components["schemas"]["LeadTimeChip"]) | components["schemas"]["AddShiftChip"]) | components["schemas"]["LaneDelayChip"]) | components["schemas"]["MachineDownChip"]) | components["schemas"]["CustomerPriceChip"]) | components["schemas"]["SafetyDaysChip"]) | components["schemas"]["FxChip"]) | components["schemas"]["SupplierPriceChip"]))[];
      "dataset"?: (components["schemas"]["Dataset"] | null);
      "version"?: (string | null);
    };
  };
}
