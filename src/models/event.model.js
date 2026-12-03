import { createSqlRepository } from "../db/sqlRepository.js";

export const EventModel = createSqlRepository("events", { jsonColumns: ["focusKeywords", "gallery", "customFields", "audience", "audienceUsers", "audienceTeam"] });
export const EventVolunteerModel = createSqlRepository("event_volunteers");
