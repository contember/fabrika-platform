-- The result an access check posted, for the console page its check run links to (the spec
-- `docs/specs/access-diff-as-a-github-check.md`, slice 4): the classification in the approval page's shape, or the
-- refusal. On the Worker the row holds the `sha256:` reference to its object, as a run's classification does. NULL on a
-- row posted before this column.
ALTER TABLE pull_request_access_checks ADD COLUMN result_json TEXT;
