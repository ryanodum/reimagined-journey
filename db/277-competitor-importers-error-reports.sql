-- Tenant and member visibility follows the existing office operation receipt.
ALTER TABLE fsm_office.operations ADD COLUMN error_report_csv text;

ALTER TABLE job_imports DROP CONSTRAINT job_imports_count_jobs_check,
    ADD CONSTRAINT job_imports_count_jobs_check CHECK (count_jobs BETWEEN 1 AND 5000);

ALTER TABLE clients ADD COLUMN company_name text;
GRANT SELECT(company_name), INSERT(company_name), UPDATE(company_name) ON clients TO fsm_app_runtime;
