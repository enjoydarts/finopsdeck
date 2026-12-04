ALTER TABLE github_cost_product_receipts ADD COLUMN sku_evidence TEXT CHECK (
  sku_evidence IS NULL OR (
    typeof(sku_evidence) = 'text' AND length(CAST(sku_evidence AS BLOB)) <= 16384 AND
    CASE WHEN json_valid(sku_evidence) THEN
      json_type(sku_evidence) = 'array' AND (
        json_array_length(sku_evidence) = 0 OR (
          json_array_length(sku_evidence) = 2 AND json_type(sku_evidence, '$[0]') = 'text'
          AND json_type(sku_evidence, '$[1]') = 'array' AND json_array_length(sku_evidence, '$[1]') BETWEEN 1 AND 128
        )
      )
    ELSE 0 END
  )
);
