CREATE TABLE `guild_departures` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`departed_at` integer,
	`checked_at` integer NOT NULL
);
