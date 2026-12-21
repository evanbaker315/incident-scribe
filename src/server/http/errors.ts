import type { ErrorRequestHandler, Response } from "express";
import { z } from "zod";
import type { ApiError } from "../../shared/api";
import { LifecycleError } from "../incidents/lifecycle";

/**
 * Throw this from a route (or from a ManualActions implementation) to control
 * the status and the ApiError the dashboard shows.
 */
export class ApiHttpError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
    ) {
        super(message);
        this.name = "ApiHttpError";
    }
}

export function sendError(res: Response, status: number, code: string, message: string): void {
    const body: ApiError = { error: { code, message } };
    res.status(status).json(body);
}

const LIFECYCLE_STATUS: Record<LifecycleError["code"], number> = {
    not_found: 404,
    conflict: 409,
    live_disabled: 409,
};

/** Turns anything a route throws into the ApiError shape from src/shared/api.ts. */
export const errorHandler: ErrorRequestHandler = (error, _req, res, _next) => {
    void _next;
    if (error instanceof ApiHttpError) {
        return sendError(res, error.status, error.code, error.message);
    }
    if (error instanceof LifecycleError) {
        return sendError(res, LIFECYCLE_STATUS[error.code], error.code, error.message);
    }
    if (error instanceof z.ZodError) {
        const message = error.issues
            .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ` : "") + issue.message)
            .join("; ");
        return sendError(res, 400, "invalid_request", message);
    }
    // express.json() reports malformed JSON this way.
    if ((error as { type?: unknown })?.type === "entity.parse.failed") {
        return sendError(res, 400, "invalid_json", "The request body is not valid JSON.");
    }
    console.error("[api] unhandled error", error);
    sendError(
        res,
        500,
        "internal_error",
        "Something went wrong on the server. See the server log.",
    );
};
