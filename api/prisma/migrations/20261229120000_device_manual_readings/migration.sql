-- Printers no agent can read (USB on a PC without the agent, off the
-- network): the customer sends the counter and someone types it in. Their
-- readings are ordinary metrics rows - see Device.manualReadings.
ALTER TABLE "devices" ADD COLUMN "manual_readings" BOOLEAN NOT NULL DEFAULT false;
