import crypto from "crypto";

import { sendSuccess, sendError } from "../lib/apiResponse.js";
import {
  getSessionStatus,
  startSession,
  deleteSession,
  confirmDuplicateSession,
  cancelDuplicateSession,
  isSessionPaired,
  resumePairingIfIdle,
} from "../services/session.manager.js";
import {
  createOwnedSession,
  deleteSessionOwnership,
  listOwnedSessionIds,
  listSessionOwnerships,
} from "../services/session-ownership.store.js";
import { sanitizeSessionId } from "../lib/sessionId.js";

const UNPAIRED_SESSION_STATUS = Object.freeze({
  status: "close",
  isReady: false,
  user: null,
});

/**
 * Pastikan sesi berjalan: nyalakan bila belum dimuat, atau lanjutkan pairing
 * bila QR sebelumnya kedaluwarsa tanpa di-scan.
 */
const ensurePairingSession = async (sessionId) => {
  if (!getSessionStatus(sessionId)) {
    await startSession(sessionId);
    return;
  }

  await resumePairingIfIdle(sessionId);
};

const buildSessionSummaries = async (sessionOwnerships, includeOwnerId) => {
  const sessions = await Promise.all(
    sessionOwnerships.map(async ({ ownerId, sessionId }) => {
      /**
       * Sesi yang belum di-scan tidak dinyalakan hanya karena daftar dibuka;
       * cukup laporkan sebagai belum tertaut.
       */
      if (!getSessionStatus(sessionId) && isSessionPaired(sessionId)) {
        await startSession(sessionId);
      }

      const session = getSessionStatus(sessionId) ?? UNPAIRED_SESSION_STATUS;

      return {
        ...(includeOwnerId ? { ownerId } : {}),
        sessionId,
        status: session.status,
        isReady: session.isReady,
        phoneNumber: session.user?.phoneNumber ?? null,
        name: session.user?.name ?? null,
        connectedAt: session.user?.connectedAt ?? null,
      };
    }),
  );

  return sessions.filter(Boolean);
};

export const handleCreateSession = async (request, response) => {
  /**
   * Pakai ulang sesi milik owner yang belum pernah di-scan agar klik "Link
   * WhatsApp" berulang tidak menumpuk sesi yatim yang terus membuat QR.
   */
  const ownedSessionIds = await listOwnedSessionIds(request.ownerId);
  const reusableSessionId = ownedSessionIds.find(
    (ownedSessionId) => !isSessionPaired(ownedSessionId),
  );
  const sessionId = reusableSessionId ?? crypto.randomUUID();

  if (!reusableSessionId) {
    await createOwnedSession(request.ownerId, sessionId);
  }

  await ensurePairingSession(sessionId);

  return sendSuccess(response, {
    statusCode: 201,
    message: "Sesi WhatsApp berhasil dibuat",
    data: {
      sessionId,
      session: getSessionStatus(sessionId),
    },
  });
};

export const handleGetSessionStatus = async (request, response) => {
  const sessionId = sanitizeSessionId(request.params.sessionId);

  if (!sessionId) {
    return sendError(response, {
      statusCode: 400,
      message: "Format sessionId tidak valid",
    });
  }

  await ensurePairingSession(sessionId);

  const session = getSessionStatus(sessionId);

  return sendSuccess(response, {
    statusCode: 200,
    message: "Status sesi WhatsApp berhasil diambil",
    data: session,
  });
};

/**
 * Controller untuk menampilkan daftar seluruh sesi yang dikelola.
 */
export const handleListSessions = async (request, response) => {
  const ownedSessionIds = await listOwnedSessionIds(request.ownerId);
  const sessions = await buildSessionSummaries(
    ownedSessionIds.map((sessionId) => ({
      ownerId: request.ownerId,
      sessionId,
    })),
    false,
  );

  return sendSuccess(response, {
    statusCode: 200,
    message: "Daftar sesi berhasil diambil",
    data: sessions,
  });
};

export const handleListAllSessions = async (_request, response) => {
  const sessionOwnerships = await listSessionOwnerships();
  const sessions = await buildSessionSummaries(sessionOwnerships, true);

  return sendSuccess(response, {
    statusCode: 200,
    message: "Daftar seluruh sesi berhasil diambil",
    data: sessions,
  });
};

/**
 * Controller untuk logout sekaligus menghapus sebuah sesi.
 */
export const handleDeleteSession = async (request, response) => {
  const sessionId = sanitizeSessionId(request.params.sessionId);

  if (!sessionId) {
    return sendError(response, {
      statusCode: 400,
      message: "Format sessionId tidak valid",
    });
  }

  await deleteSession(sessionId);
  await deleteSessionOwnership(request.ownerId, sessionId);

  return sendSuccess(response, {
    statusCode: 200,
    message: "Sesi berhasil dihapus dan dilogout",
    data: null,
  });
};

/**
 * Controller untuk melanjutkan sesi yang menunggu konfirmasi konflik nomor.
 * Sesi lama dengan nomor yang sama akan di-logout.
 */
export const handleConfirmDuplicateSession = async (req, res) => {
  const sessionId = sanitizeSessionId(req.params.sessionId);

  if (!sessionId) {
    return sendError(res, {
      statusCode: 400,
      message: "Format sessionId tidak valid",
    });
  }

  const ownedSessionIds = await listOwnedSessionIds(req.ownerId);
  const deletedSessionIds = await confirmDuplicateSession(
    sessionId,
    ownedSessionIds,
  );

  if (!deletedSessionIds) {
    return sendError(res, {
      statusCode: 409,
      message: "Tidak ada konflik nomor yang menunggu konfirmasi",
    });
  }

  await Promise.all(
    deletedSessionIds.map((deletedSessionId) =>
      deleteSessionOwnership(req.ownerId, deletedSessionId),
    ),
  );

  return sendSuccess(res, {
    statusCode: 200,
    message: "Sesi lama dilogout, sesi baru dilanjutkan",
    data: getSessionStatus(sessionId),
  });
};

/**
 * Controller untuk membatalkan sesi yang menunggu konfirmasi konflik nomor.
 * Sesi baru dihapus dan sesi lama tetap aktif.
 */
export const handleCancelDuplicateSession = async (req, res) => {
  const sessionId = sanitizeSessionId(req.params.sessionId);

  if (!sessionId) {
    return sendError(res, {
      statusCode: 400,
      message: "Format sessionId tidak valid",
    });
  }

  const cancelled = await cancelDuplicateSession(sessionId);

  if (!cancelled) {
    return sendError(res, {
      statusCode: 409,
      message: "Tidak ada konflik nomor yang menunggu konfirmasi",
    });
  }

  await deleteSessionOwnership(req.ownerId, sessionId);

  return sendSuccess(res, {
    statusCode: 200,
    message: "Sesi baru dibatalkan, sesi lama tetap aktif",
    data: null,
  });
};
