ALTER TABLE git_workspace_operations ADD COLUMN expected_head_sha TEXT;
ALTER TABLE git_workspace_operations ADD COLUMN completion_token TEXT;
ALTER TABLE runs ADD COLUMN terminal_reason TEXT;
