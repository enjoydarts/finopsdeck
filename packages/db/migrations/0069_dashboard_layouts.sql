CREATE TABLE dashboard_layouts (
  scope TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision BETWEEN 1 AND 9007199254740991),
  -- Reset keeps this row and its revision so an older form cannot recreate a previous layout.
  layout_json TEXT CHECK (layout_json IS NULL OR json_valid(layout_json))
);
