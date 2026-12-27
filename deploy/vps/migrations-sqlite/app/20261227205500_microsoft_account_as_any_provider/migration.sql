UPDATE `account` SET `auth_type` = 'oauth', `provider` = 'microsoft' WHERE `auth_type` = 'oauthMicrosoft';--> statement-breakpoint
UPDATE `account` SET `synced_services` = '["Mail"]' WHERE `provider` = 'microsoft' AND `synced_services` LIKE '%"Mail"%';
