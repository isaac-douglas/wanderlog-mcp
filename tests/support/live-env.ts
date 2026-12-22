// Hands the global setup's environment to each test worker.
import { inject } from "vitest";

Object.assign(process.env, inject("liveEnv"));
