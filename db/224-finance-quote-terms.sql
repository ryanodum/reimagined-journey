ALTER TABLE quotes ADD COLUMN deposit_allow_card boolean NOT NULL DEFAULT true,
 ADD COLUMN deposit_allow_ach boolean NOT NULL DEFAULT false,
 ADD COLUMN installment_terms jsonb NOT NULL DEFAULT '[]'::jsonb
 CHECK (jsonb_typeof(installment_terms)='array' AND jsonb_array_length(installment_terms)<=100);
