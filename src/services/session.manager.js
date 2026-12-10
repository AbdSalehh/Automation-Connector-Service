import {
  makeWASocket,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage,
  normalizeMessageContent,
  getAllBinaryNodeChildren,
} from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import fs from "fs";
import path from "path";

import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import {
  extractNumberFromJid,
  resolveCanonicalJid,
  resolveSenderNumber,
  toWhatsappJid,
} from "../lib/phoneNumber.js";
import { forwardInboundMessage } from "./webhook.service.js";
import {
  publishChatUpdate,
  publishInboundMessage,
  publishSessionUpdate,
} from "./realtime.service.js";
import { detectMessageType, extractMediaInfo } from "../lib/messageType.js";
import { uploadInboundMedia } from "./media.service.js";
import {
  addChatMessage,
  clearSessionChatCache,
  findCallMessageId,
  findStoredCall,
  getContactNames,
  isViewOncePlaceholderStored,
  resolveContactNames,
  messageExists,
  registerJidAlias,
  removeJidAliases,
  findStoredMessage,
  updateStoredMessageMedia,
  resolveStoredCanonicalJid,
  updateConversationName,
  upsertContactNames,
} from "./chat.store.js";
import {
  recordStoryReaction,
  recordStoryView,
  upsertStory,
} from "./story.store.js";
import { isChatExcluded } from "./excludedChat.store.js";
import { createCallLogTappedLogger } from "../lib/callLogTap.js";
import { createSerialQueue } from "../lib/serialQueue.js";
import { isAnsweredTerminate } from "../lib/callState.js";
import { toPublicMedia } from "../lib/publicMedia.js";

/**
 * Menyimpan seluruh sesi WhatsApp aktif dalam memori.
 * Key berupa sessionId, value berupa objek berisi socket,
 * status koneksi, dan QR code dalam bentuk data URL.
 */
const sessions = new Map();

/**
 * Menyimpan timer reconnect yang tertunda per session sehingga hanya ada
 * satu percobaan reconnect pada satu waktu.
 */
const reconnectTimers = new Map();

/**
 * Menyimpan jumlah percobaan reconnect berturut-turut per session untuk
 * menghitung backoff. Direset saat koneksi berhasil terbuka.
 */
const reconnectAttempts = new Map();

/**
 * Menandai session yang sedang dalam proses `startSession` agar pemanggilan
 * paralel tidak membuat beberapa socket sekaligus.
 */
const startingSessions = new Set();

const activeCalls = new Map();

const normalizeIdentityJid = (jid) => {
  if (!jid) {
    return "";
  }

  const [identity, server] = String(jid).split("@");
  const [user] = identity.split(":");

  return server ? `${user}@${server}` : String(jid);
};

const getSessionIdentityJids = (session) =>
  new Set(
    [
      session?.socket?.user?.id,
      session?.socket?.user?.lid,
      session?.phoneNumber ? toWhatsappJid(session.phoneNumber) : "",
      ...(session?.identityJids || []),
    ]
      .map(normalizeIdentityJid)
      .filter(Boolean),
  );

const isSessionIdentityJid = (session, jid) => {
  const normalizedJid = normalizeIdentityJid(jid);

  return Boolean(
    normalizedJid && getSessionIdentityJids(session).has(normalizedJid),
  );
};

const findConnectedSessionByJids = (candidateJids, excludedSessionId) => {
  const normalizedCandidates = new Set(
    candidateJids.map(normalizeIdentityJid).filter(Boolean),
  );

  return [...sessions.entries()].find(
    ([candidateSessionId, candidateSession]) =>
      candidateSessionId !== excludedSessionId &&
      candidateSession.status === "open" &&
      [...getSessionIdentityJids(candidateSession)].some((identityJid) =>
        normalizedCandidates.has(identityJid),
      ),
  );
};

const RECONNECT_BASE_DELAY_MS = 3000;
const RECONNECT_MAX_DELAY_MS = 60000;

/**
 * Membersihkan timer dan penghitung reconnect milik sebuah session.
 */
const clearReconnectState = (sessionId) => {
  const timer = reconnectTimers.get(sessionId);

  if (timer) {
    clearTimeout(timer);
    reconnectTimers.delete(sessionId);
  }

  reconnectAttempts.delete(sessionId);
};

/**
 * Menjadwalkan satu reconnect dengan backoff bertahap. Bila sudah ada timer
 * yang menunggu, penjadwalan baru diabaikan agar tidak menumpuk koneksi.
 */
const scheduleReconnect = (sessionId) => {
  if (reconnectTimers.has(sessionId)) {
    return;
  }

  const attempt = (reconnectAttempts.get(sessionId) || 0) + 1;
  reconnectAttempts.set(sessionId, attempt);

  const delayMs = Math.min(
    RECONNECT_BASE_DELAY_MS * 2 ** (attempt - 1),
    RECONNECT_MAX_DELAY_MS,
  );

  logger.info(
    { sessionId, attempt, delayMs },
    "Menjadwalkan reconnect WhatsApp",
  );

  const timer = setTimeout(() => {
    reconnectTimers.delete(sessionId);

    startSession(sessionId).catch((error) => {
      logger.error(
        { err: error?.message, sessionId },
        "Gagal reconnect WhatsApp",
      );

      scheduleReconnect(sessionId);
    });
  }, delayMs);

  reconnectTimers.set(sessionId, timer);
};

/**
 * Mengembalikan path folder penyimpanan auth untuk sebuah sesi.
 * Setiap sesi memiliki subfolder tersendiri di dalam folder dasar.
 */
const getSessionAuthFolder = (sessionId) => {
  return path.join(env.authFolder, sessionId);
};

/**
 * Mengubah timestamp Unix (detik) dari Baileys menjadi string ISO.
 * Nilai dapat berupa number maupun objek Long, sehingga keduanya ditangani.
 */
const convertUnixToIso = (timestamp) => {
  if (!timestamp) {
    return null;
  }

  const seconds =
    typeof timestamp === "number"
      ? timestamp
      : (timestamp.toNumber?.() ?? Number(timestamp));

  if (!seconds) {
    return null;
  }

  return new Date(seconds * 1000).toISOString();
};

/**
 * Membuka lapisan pembungkus pesan WhatsApp (pesan sementara, sekali lihat,
 * dokumen ber-caption, pesan yang diedit, dan sejenisnya) agar isi pesan yang
 * sebenarnya bisa dibaca.
 *
 * Memakai `normalizeMessageContent` milik Baileys alih-alih daftar pembungkus
 * sendiri. Daftar lokal sebelumnya tidak mengenal `viewOnceMessageV2Extension`
 * (pesan suara sekali lihat) maupun `editedMessage`, sehingga pesan tersebut
 * terbaca kosong lalu dibuang. Baileys juga memakai fungsi yang sama saat
 * mengunduh media, jadi deteksi dan unduhan selalu sepakat soal isinya.
 */
const unwrapMessage = (messageContent) => {
  if (!messageContent) {
    return null;
  }

  return normalizeMessageContent(messageContent) ?? null;
};

/**
 * Menandai apakah sebuah pesan dibungkus sebagai pesan sekali lihat. Hanya
 * dipakai untuk logging diagnostik; isi pesannya tetap ditampilkan sebagai
 * pesan biasa di web.
 */
const isViewOnceMessage = (messageContent) =>
  Boolean(
    messageContent?.viewOnceMessage ||
    messageContent?.viewOnceMessageV2 ||
    messageContent?.viewOnceMessageV2Extension ||
    messageContent?.ephemeralMessage?.message?.viewOnceMessage ||
    messageContent?.ephemeralMessage?.message?.viewOnceMessageV2,
  );

/**
 * Membaca isi teks dari berbagai kemungkinan struktur pesan WhatsApp:
 * teks biasa, balasan (reply), caption media, maupun balasan tombol.
 */
const extractMessageText = (rawMessageContent) => {
  const messageContent = unwrapMessage(rawMessageContent);

  if (!messageContent) {
    return "";
  }

  return (
    messageContent.conversation ||
    messageContent.extendedTextMessage?.text ||
    messageContent.imageMessage?.caption ||
    messageContent.videoMessage?.caption ||
    messageContent.documentMessage?.caption ||
    messageContent.buttonsResponseMessage?.selectedDisplayText ||
    messageContent.listResponseMessage?.title ||
    messageContent.templateButtonReplyMessage?.selectedDisplayText ||
    ""
  );
};

const extractSharedMessageData = (messageContent, messageType) => {
  if (messageType === "location") {
    const location =
      messageContent.locationMessage || messageContent.liveLocationMessage;

    if (!location) {
      return null;
    }

    const latitude = Number(location.degreesLatitude);
    const longitude = Number(location.degreesLongitude);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return null;
    }

    return {
      latitude,
      longitude,
      name: location.name || "",
      address: location.address || "",
      url: `https://www.google.com/maps/search/?api=1&query=${latitude},${longitude}`,
    };
  }

  if (messageType === "contact") {
    const singleContact = messageContent.contactMessage;
    const contactEntries = singleContact
      ? [singleContact]
      : messageContent.contactsArrayMessage?.contacts || [];
    const contacts = contactEntries
      .map((contactEntry) => {
        const vcard = contactEntry?.vcard || "";
        const phoneNumber =
          vcard.match(/(?:TEL[^:]*:)([^\r\n]+)/i)?.[1]?.trim() || "";

        return {
          displayName: contactEntry?.displayName || "Kontak WhatsApp",
          phoneNumber,
        };
      })
      .filter(
        (contactEntry) => contactEntry.displayName || contactEntry.phoneNumber,
      );

    if (contacts.length === 0) {
      return null;
    }

    return {
      contacts,
      contactCount: contacts.length,
    };
  }

  return null;
};

/**
 * Mengunduh byte media dari sebuah pesan lalu mengunggahnya ke Cloudinary.
 * Ukuran dicek lebih dulu agar berkas melebihi batas tidak ikut diunduh,
 * sehingga RAM dan bandwidth AWS tetap hemat. Mengembalikan metadata media
 * (termasuk URL HTTPS) atau null bila dilewati/gagal.
 */
/** Jenis media yang hanya disimpan preview-nya sampai pengguna mengunduh. */
const DEFERRED_MEDIA_TYPES = new Set(["image", "video", "document"]);
const MEDIA_CONTENT_KEYS = ["imageMessage", "videoMessage", "ptvMessage", "documentMessage"];
const MAX_PREVIEW_BYTES = 64 * 1024;

const toBase64 = (value) => (value ? Buffer.from(value).toString("base64") : null);

/**
 * Media hemat penyimpanan: hanya thumbnail bawaan WhatsApp (`jpegThumbnail`,
 * beberapa KB) yang disimpan sebagai preview, ditambah data unduhan di
 * `_source` (khusus server). Berkas penuh baru diunduh dan diunggah ke
 * storage saat pengguna menekan tombol unduh di chat.
 */
const buildDeferredMedia = (incomingMessage, messageContent, mediaInfo) => {
  const contentKey = MEDIA_CONTENT_KEYS.find((key) => messageContent?.[key]);
  const content = contentKey ? messageContent[contentKey] : null;

  if (!content?.mediaKey || !(content.directPath || content.url)) {
    return null;
  }

  const thumbnail = content.jpegThumbnail;
  const previewUrl =
    thumbnail?.length && thumbnail.length <= MAX_PREVIEW_BYTES
      ? `data:image/jpeg;base64,${toBase64(thumbnail)}`
      : null;

  return {
    url: "",
    previewUrl,
    mimetype: mediaInfo.mimetype,
    fileName: mediaInfo.fileName,
    fileLength: mediaInfo.fileLength,
    width: Number(content.width) || null,
    height: Number(content.height) || null,
    isVideoNote: mediaInfo.isVideoNote,
    deferred: true,
    _source: {
      contentKey,
      url: content.url || null,
      directPath: content.directPath || null,
      mediaKey: toBase64(content.mediaKey),
      fileEncSha256: toBase64(content.fileEncSha256),
      fileSha256: toBase64(content.fileSha256),
      remoteJid: incomingMessage.key.remoteJid,
      participant: incomingMessage.key.participant || null,
      fromMe: Boolean(incomingMessage.key.fromMe),
    },
  };
};

const downloadAndUploadMedia = async (
  incomingMessage,
  messageContent,
  messageType,
  sessionId,
  { defer = false } = {},
) => {
  const mediaInfo = extractMediaInfo(messageContent, messageType);

  if (!mediaInfo) {
    return null;
  }

  if (defer && DEFERRED_MEDIA_TYPES.has(messageType) && mediaInfo.isDownloadable) {
    const deferredMedia = buildDeferredMedia(incomingMessage, messageContent, mediaInfo);

    if (deferredMedia) {
      return deferredMedia;
    }
  }

  /**
   * Media yang dilewati atau gagal diunduh tetap disimpan sebagai metadata
   * tanpa URL. Tanpa penanda ini pesan dokumen/gambar yang gagal diproses
   * tersimpan dengan `media: null` sehingga tidak menampilkan apa pun di
   * frontend — pesan terlihat hilang. Dengan `unavailable`, frontend bisa
   * menampilkan nama berkas beserta alasannya.
   */
  const buildUnavailableMedia = (reason) => ({
    url: "",
    mimetype: mediaInfo.mimetype,
    fileName: mediaInfo.fileName,
    fileLength: mediaInfo.fileLength,
    isVideoNote: mediaInfo.isVideoNote,
    unavailable: true,
    reason,
  });

  /**
   * WhatsApp dapat mengirim pesan sekali lihat ke perangkat tertaut tanpa
   * kunci media, karena isinya dimaksudkan hanya dibuka di ponsel. Percobaan
   * unduh pasti gagal, jadi langsung dicatat sebagai tidak tersedia.
   */
  if (!mediaInfo.isDownloadable) {
    logger.warn(
      { sessionId, messageType },
      "Media tidak membawa kunci unduhan (kemungkinan pesan sekali lihat)",
    );

    return buildUnavailableMedia("not_downloadable");
  }

  if (mediaInfo.fileLength > env.mediaMaxBytes) {
    logger.warn(
      {
        sessionId,
        fileLength: mediaInfo.fileLength,
        limit: env.mediaMaxBytes,
      },
      "Ukuran media melebihi batas, media dilewati",
    );

    return buildUnavailableMedia("too_large");
  }

  const session = sessions.get(sessionId);
  const maxAttempts = 3;

  /**
   * Unduhan media WhatsApp bisa gagal sesaat (Bad MAC, media kedaluwarsa,
   * timeout). Percobaan ulang menutup mayoritas kasus story yang hanya
   * tampil sebagai teks.
   */
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const buffer = await downloadMediaMessage(
        incomingMessage,
        "buffer",
        {},
        {
          logger,
          reuploadRequest: session?.socket?.updateMediaMessage,
        },
      );

      if (buffer.length > env.mediaMaxBytes) {
        logger.warn(
          { sessionId, bytes: buffer.length, limit: env.mediaMaxBytes },
          "Ukuran media (setelah unduh) melebihi batas, media dilewati",
        );

        return buildUnavailableMedia("too_large");
      }

      const uploadedMedia = await uploadInboundMedia(buffer, {
        mimetype: mediaInfo.mimetype,
        fileName: mediaInfo.fileName,
        messageType,
        sessionId,
      });

      if (!uploadedMedia) {
        return buildUnavailableMedia("upload_failed");
      }

      return mediaInfo.isVideoNote
        ? { ...uploadedMedia, isVideoNote: true }
        : uploadedMedia;
    } catch (error) {
      const isLastAttempt = attempt === maxAttempts;

      logger.warn(
        { err: error?.message, sessionId, attempt, maxAttempts },
        isLastAttempt
          ? "Gagal mengunduh media masuk dari WhatsApp setelah percobaan ulang"
          : "Gagal mengunduh media masuk, mencoba ulang",
      );

      if (isLastAttempt) {
        return buildUnavailableMedia("download_failed");
      }

      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }

  return buildUnavailableMedia("download_failed");
};

/**
 * Menangani pesan masuk untuk sebuah sesi lalu meneruskannya
 * ke webhook AutoFlow. Pesan dari diri sendiri diabaikan untuk
 * mencegah perulangan tak terbatas. Media (gambar/video/audio/dokumen)
 * diunduh lalu diunggah ke Cloudinary, dan URL-nya disertakan di payload.
 */
const extractReplyContext = (messageContent) => {
  const content = unwrapMessage(messageContent);
  const contentEntry = Object.values(content || {}).find(
    (value) => value?.contextInfo,
  );
  const contextInfo = contentEntry?.contextInfo;

  if (!contextInfo?.stanzaId || !contextInfo.quotedMessage) {
    return null;
  }

  return {
    id: contextInfo.stanzaId,
    senderJid: contextInfo.participant || null,
    message: extractMessageText(contextInfo.quotedMessage),
    messageType: detectMessageType(unwrapMessage(contextInfo.quotedMessage)),
  };
};

const extractMentionJids = (messageContent) => {
  const content = unwrapMessage(messageContent);
  const contentEntry = Object.values(content || {}).find(
    (value) => value?.contextInfo?.mentionedJid?.length,
  );

  return Array.from(new Set(contentEntry?.contextInfo?.mentionedJid || []));
};

const resolveMentions = (mentionJids, contactNames) =>
  mentionJids.map((mentionJid) => ({
    jid: mentionJid,
    number: extractNumberFromJid(mentionJid),
    name:
      contactNames.get(mentionJid) ||
      extractNumberFromJid(mentionJid) ||
      "Kontak WhatsApp",
  }));

const resolveConversationName = async (socket, remoteJid, contactNames) => {
  const storedName = contactNames?.get(remoteJid) || "";

  if (storedName) {
    return storedName;
  }

  if (remoteJid.endsWith("@g.us")) {
    try {
      const metadata = await socket.groupMetadata(remoteJid);
      return metadata.subject || "Grup WhatsApp";
    } catch (error) {
      logger.warn(
        { err: error?.message, remoteJid },
        "Nama grup WhatsApp tidak dapat diambil",
      );

      return "Grup WhatsApp";
    }
  }

  return "";
};

const createIncomingMessageHandler = (sessionId) => {
  /**
   * Memproses satu pesan masuk. Dipisah dari loop agar kegagalan pada satu
   * pesan (mis. database sesaat tidak tersedia) hanya melewatkan pesan itu,
   * bukan seluruh sisa batch.
   */
  const processIncomingMessage = async (incomingMessage) => {
    /**
     * WhatsApp TIDAK mengirim isi media sekali lihat ke perangkat tertaut:
     * yang tiba hanya node `<unavailable type="view_once">` tanpa konten
     * terenkripsi. Baileys menandainya `key.isViewOnce` dengan
     * `message: null`. Stub ini tetap diproses sebagai placeholder agar
     * pesannya muncul di linimasa chat, bukan hilang tanpa jejak.
     */
    const isViewOncePlaceholder =
      !incomingMessage.message && Boolean(incomingMessage.key?.isViewOnce);

    if (!incomingMessage.message && !isViewOncePlaceholder) {
      return;
    }

    const remoteJid = incomingMessage.key.remoteJid || "";

    if (remoteJid === "status@broadcast") {
      if (!incomingMessage.message) {
        return;
      }

      const messageContent = unwrapMessage(incomingMessage.message);
      const messageType = detectMessageType(messageContent);
      const messageText = extractMessageText(incomingMessage.message);
      const senderJid =
        incomingMessage.key.participantPn ||
        incomingMessage.key.participant ||
        incomingMessage.key.remoteJidAlt ||
        "";

      if (!incomingMessage.key.id || !senderJid) {
        return;
      }

      const isDownloadableMedia = [
        "image",
        "video",
        "audio",
        "document",
        "sticker",
      ].includes(messageType);
      const sharedMessageData = extractSharedMessageData(
        messageContent,
        messageType,
      );

      if (!messageText && !isDownloadableMedia && !sharedMessageData) {
        return;
      }

      const isAlreadyStored = await messageExists(
        sessionId,
        incomingMessage.key.id,
      );
      /**
       * Story membawa LID (`participant`) dan nomor telepon (`participantPn`)
       * sekaligus. Pasangan ini didaftarkan sebagai alias agar nama kontak
       * yang tersimpan di bawah salah satu varian bisa ditemukan dari varian
       * lainnya.
       */
      const storyLidJid = [
        incomingMessage.key.participant,
        incomingMessage.key.remoteJidAlt,
      ].find((jid) => jid?.endsWith("@lid"));
      const storyPhoneJid = [
        incomingMessage.key.participantPn,
        incomingMessage.key.participant,
        incomingMessage.key.remoteJidAlt,
      ].find((jid) => jid?.endsWith("@s.whatsapp.net"));

      if (storyLidJid && storyPhoneJid) {
        await registerJidAlias(sessionId, storyLidJid, storyPhoneJid);
      }

      /**
       * Nama awal memakai resolver yang sama dengan daftar percakapan, lalu
       * `pushName` (username) hanya sebagai cadangan. Nama final tetap
       * diselesaikan ulang saat story dibaca.
       */
      const isOwnStory = Boolean(incomingMessage.key.fromMe);
      const contactNames = isOwnStory
        ? new Map()
        : await resolveContactNames(sessionId, [senderJid]);
      /**
       * Story sendiri selalu bernama akun ini; nama dari buku kontak tidak
       * berlaku untuk identitas sendiri.
       */
      const senderName = isOwnStory
        ? sessions.get(sessionId)?.name || incomingMessage.pushName || ""
        : contactNames.get(senderJid) || incomingMessage.pushName || "";
      const media = isAlreadyStored
        ? undefined
        : isDownloadableMedia
          ? await downloadAndUploadMedia(
              incomingMessage,
              messageContent,
              messageType,
              sessionId,
            )
          : sharedMessageData;
      const sentAt = new Date(
        convertUnixToIso(incomingMessage.messageTimestamp),
      );

      await upsertStory(sessionId, {
        whatsappId: incomingMessage.key.id,
        senderJid,
        senderName,
        messageType,
        message: messageText,
        media,
        fromMe: Boolean(incomingMessage.key.fromMe),
        sentAt,
        expiresAt: new Date(sentAt.getTime() + 24 * 60 * 60 * 1000),
      });

      return;
    }

    const isFromMe = Boolean(incomingMessage.key.fromMe);

    /**
     * Pesan fromMe (dikirim dari HP, bukan dari API ini) tidak punya
     * `senderPn`/`participantPn`; nomor lawan bicara diambil dari
     * `remoteJid` itu sendiri.
     */
    const sender = isFromMe
      ? extractNumberFromJid(remoteJid)
      : resolveSenderNumber(incomingMessage.key);
    const messageText = extractMessageText(incomingMessage.message);
    const messageContent = unwrapMessage(incomingMessage.message);
    const mentionJids = extractMentionJids(incomingMessage.message);
    const session = sessions.get(sessionId);
    const sessionUserJid = session?.phoneNumber
      ? toWhatsappJid(session.phoneNumber)
      : "";
    const messageIdentityJids = [remoteJid, incomingMessage.key.remoteJidAlt];
    const isSelfConversation =
      !remoteJid.endsWith("@g.us") &&
      messageIdentityJids.some((identityJid) =>
        isSessionIdentityJid(session, identityJid),
      );
    const resolvedMessageJid = isSelfConversation
      ? sessionUserJid
      : resolveCanonicalJid(incomingMessage.key);
    const alternatePhoneJid = [
      incomingMessage.key.remoteJidAlt,
      incomingMessage.key.senderPn,
      incomingMessage.key.participantPn,
    ].find((jid) => jid?.endsWith("@s.whatsapp.net"));

    const senderJid =
      incomingMessage.key.participant ||
      incomingMessage.key.participantPn ||
      remoteJid;

    const canonicalSenderJid = await resolveStoredCanonicalJid(
      sessionId,
      senderJid,
    );

    const conversationJid = isSelfConversation
      ? sessionUserJid
      : await resolveStoredCanonicalJid(sessionId, resolvedMessageJid);

    const contactNames = await getContactNames(sessionId, [
      senderJid,
      canonicalSenderJid,
      remoteJid,
      conversationJid,
      resolvedMessageJid,
      alternatePhoneJid,
      ...mentionJids,
    ]);

    const senderName =
      contactNames.get(senderJid) ||
      contactNames.get(canonicalSenderJid) ||
      incomingMessage.pushName ||
      "";
    const mentions = resolveMentions(mentionJids, contactNames);

    const messageType = isViewOncePlaceholder
      ? "view_once"
      : detectMessageType(messageContent);

    if (isViewOnceMessage(incomingMessage.message)) {
      logger.info(
        {
          sessionId,
          messageType,
          isFromMe,
          contentKeys: Object.keys(messageContent || {}),
        },
        "Pesan sekali lihat diterima, ditampilkan sebagai pesan biasa",
      );
    }

    const isDownloadableMedia = [
      "image",
      "video",
      "audio",
      "document",
      "sticker",
    ].includes(messageType);
    const sharedMessageData = extractSharedMessageData(
      messageContent,
      messageType,
    );
    const replyTo = extractReplyContext(incomingMessage.message);

    if (
      !isSelfConversation &&
      remoteJid.endsWith("@lid") &&
      alternatePhoneJid
    ) {
      await registerJidAlias(
        sessionId,
        remoteJid,
        alternatePhoneJid,
        isFromMe ? "" : senderName,
      );
    }

    const conversationName = isSelfConversation
      ? session?.name || ""
      : remoteJid.endsWith("@g.us")
        ? await resolveConversationName(session?.socket, remoteJid)
        : contactNames.get(conversationJid) ||
          contactNames.get(resolvedMessageJid) ||
          contactNames.get(alternatePhoneJid) ||
          contactNames.get(remoteJid) ||
          (isFromMe ? "" : senderName);

    /** Lewati hanya bila benar-benar kosong: tanpa teks dan bukan media. */
    if (
      !messageText &&
      !isDownloadableMedia &&
      !sharedMessageData &&
      !isViewOncePlaceholder
    ) {
      return;
    }

    /**
     * Nomor pengirim bisa tidak teresolusi bila remoteJid berupa `@lid`
     * dan kontaknya belum tersinkron dengan `senderPn`. Pesan tetap
     * disimpan ke cache (percakapan tetap muncul), hanya webhook yang
     * dilewati karena butuh nomor tujuan balasan yang valid.
     */
    if (!sender) {
      logger.warn(
        { sessionId, remoteJid },
        "Nomor pengirim tidak dapat diresolusi dari LID, webhook dilewati",
      );
    }

    logger.info(
      { sessionId, sender, messageType, isFromMe },
      "Pesan WhatsApp diterima",
    );

    /**
     * Baileys meminta ponsel mengirim ulang isi pesan yang tiba tanpa konten
     * (placeholder resend). Bila ponsel mengabulkannya, pesan yang sama tiba
     * lagi dengan isi lengkap. Baris placeholder yang sudah tersimpan tidak
     * boleh menghalangi unduhan media aslinya.
     */
    const isAlreadyStored =
      (await messageExists(sessionId, incomingMessage.key.id)) &&
      !(await isViewOncePlaceholderStored(sessionId, incomingMessage.key.id));
    const isExcludedChat = await isChatExcluded(sessionId, conversationJid);
    const media = isViewOncePlaceholder
      ? {
          url: "",
          mimetype: "",
          fileName: "",
          fileLength: 0,
          unavailable: true,
          reason: "view_once",
        }
      : isAlreadyStored || isExcludedChat
        ? undefined
        : isDownloadableMedia
          ? await downloadAndUploadMedia(
              incomingMessage,
              messageContent,
              messageType,
              sessionId,
              { defer: true },
            )
          : sharedMessageData;

    const chatMessage = {
      id: incomingMessage.key.id,
      jid: conversationJid,
      sender: isSelfConversation ? session?.phoneNumber || sender : sender,
      message: messageText,
      name: isSelfConversation ? session?.name || "" : senderName,
      conversationName,
      messageType,
      media,
      replyTo,
      mentions,
      fromMe: isFromMe,
      sentAt: convertUnixToIso(incomingMessage.messageTimestamp),
      receivedAt: new Date().toISOString(),
    };

    /**
     * Chat tersembunyi tidak disimpan ke cache maupun dipublikasikan
     * realtime agar tidak muncul di daftar dan tidak memakai storage,
     * namun webhook di bawah tetap jalan untuk automation.
     */
    if (!isExcludedChat) {
      await addChatMessage(sessionId, conversationJid, chatMessage);

      await publishChatUpdate(sessionId, chatMessage);
    }

    /**
     * Webhook engine (menggerakkan workflow) hanya dipicu untuk pesan
     * masuk yang bukan fromMe dan punya sender valid, agar tidak
     * memicu balasan otomatis atas pesan yang kita kirim sendiri.
     */
    if (!isFromMe && sender && !isViewOncePlaceholder) {
      const inboundPayload = {
        sessionId,
        sender,
        message: messageText,
        name: senderName,
        messageType,
        media,
        sentAt: chatMessage.sentAt,
        receivedAt: chatMessage.receivedAt,
      };

      await forwardInboundMessage(inboundPayload);
      await publishInboundMessage(sessionId, inboundPayload);
    }
  };

  return async ({ messages, type }) => {
    /**
     * Selain `notify` (realtime), story yang sudah ada sebelum perangkat
     * ditautkan datang lewat history sync / upsert `append`. Untuk jalur itu
     * hanya story yang masih aktif (< 24 jam) yang diproses; pesan chat
     * lama tetap diabaikan seperti sebelumnya.
     */
    const candidateMessages =
      type === "notify"
        ? messages
        : (messages || []).filter(isActiveStoryMessage);

    for (const incomingMessage of candidateMessages) {
      try {
        await processIncomingMessage(incomingMessage);
      } catch (error) {
        logger.error(
          {
            err: error?.message,
            sessionId,
            messageId: incomingMessage?.key?.id,
          },
          "Gagal memproses pesan masuk, pesan dilewati",
        );
      }
    }
  };
};

const STORY_LIFETIME_MS = 24 * 60 * 60 * 1000;

/**
 * Story (status@broadcast) yang belum kedaluwarsa. Dipakai menyaring pesan
 * dari history sync agar hanya story aktif yang disimpan.
 */
const isActiveStoryMessage = (message) => {
  if (message?.key?.remoteJid !== "status@broadcast" || !message.message) {
    return false;
  }

  const sentAtMs = new Date(convertUnixToIso(message.messageTimestamp)).getTime();

  return (
    Number.isFinite(sentAtMs) && Date.now() - sentAtMs < STORY_LIFETIME_MS
  );
};

const createCallHandler = (sessionId) => {
  return async (callEvents) => {
    const session = sessions.get(sessionId);

    for (const callEvent of callEvents || []) {
      const rawConversationJid = callEvent.groupJid || callEvent.chatId;

      /**
       * Dicatat agar arah panggilan (masuk/keluar) bisa diverifikasi langsung
       * dari log kontainer bila ada perangkat yang mengirim atribut berbeda.
       */
      logger.info(
        {
          sessionId,
          callId: callEvent.id,
          status: callEvent.status,
          chatId: callEvent.chatId,
          from: callEvent.from,
          callerPn: callEvent.callerPn,
          isGroup: Boolean(callEvent.isGroup),
        },
        "Event panggilan WhatsApp diterima",
      );

      if (!rawConversationJid || !callEvent.id) {
        continue;
      }

      /**
       * Arah panggilan ditentukan dari penelepon, bukan dari ada/tidaknya sesi
       * lain yang dikelola service ini. Baileys mengisi `from` dengan
       * `call-creator`, dan `callerPn` dengan nomor telepon asli saat `from`
       * berupa LID. Bila penelepon adalah identitas sesi ini sendiri, berarti
       * panggilan dibuat dari perangkat kita (panggilan keluar).
       */
      const isOutgoingCall = [callEvent.from, callEvent.callerPn].some(
        (identityJid) => isSessionIdentityJid(session, identityJid),
      );

      /**
       * Kandidat JID lawan bicara, diurutkan dari yang paling dipercaya. Saat
       * kita yang menelepon, lawan bicara adalah chat tujuan (`chatId`); saat
       * menerima, lawan bicara adalah si penelepon.
       */
      const counterpartCandidates = (
        callEvent.isGroup
          ? [rawConversationJid]
          : isOutgoingCall
            ? [callEvent.chatId]
            : [callEvent.callerPn, callEvent.from, callEvent.chatId]
      ).filter(
        /**
         * Identitas sesi sendiri (mis. `chatId` berupa LID kita) tidak boleh
         * ikut dianggap lawan bicara. Bila ikut, LID kita didaftarkan sebagai
         * alias nomor penelepon, dan story sendiri tampil dengan nama penelepon.
         */
        (candidateJid) =>
          candidateJid &&
          (callEvent.isGroup ||
            isOutgoingCall ||
            !isSessionIdentityJid(session, candidateJid)),
      );

      const counterpartJid = counterpartCandidates[0] || rawConversationJid;
      const counterpartPhoneJid = counterpartCandidates.find((candidateJid) =>
        candidateJid.endsWith("@s.whatsapp.net"),
      );

      let conversationJid = counterpartJid;
      let callerSessionEntry = null;
      const isSelfConversation =
        !callEvent.isGroup && isSessionIdentityJid(session, counterpartJid);

      if (isSelfConversation) {
        conversationJid = toWhatsappJid(session?.phoneNumber || "");
      } else if (!callEvent.isGroup) {
        callerSessionEntry = findConnectedSessionByJids(
          counterpartCandidates,
          sessionId,
        );

        if (callerSessionEntry) {
          const [, callerSession] = callerSessionEntry;

          conversationJid = toWhatsappJid(callerSession.phoneNumber);

          for (const participantJid of counterpartCandidates) {
            if (participantJid.endsWith("@lid")) {
              await registerJidAlias(
                sessionId,
                normalizeIdentityJid(participantJid),
                conversationJid,
                callerSession.name || "",
              );
            }
          }
        } else {
          /**
           * Seluruh kandidat merujuk lawan bicara yang sama, jadi LID di
           * antaranya aman dipetakan ke nomor aslinya. Alias ini membuat
           * panggilan berikutnya langsung jatuh ke percakapan yang benar.
           */
          if (counterpartPhoneJid) {
            for (const participantJid of counterpartCandidates) {
              if (participantJid.endsWith("@lid")) {
                await registerJidAlias(
                  sessionId,
                  normalizeIdentityJid(participantJid),
                  counterpartPhoneJid,
                );
              }
            }
          }

          const locallyResolvedJid = resolveCanonicalJid({
            remoteJid: counterpartJid,
          });

          /**
           * Panggilan tetap dicatat walau identitas belum bisa diresolusi ke
           * nomor telepon: percakapan memakai JID LID apa adanya dan akan
           * digabung otomatis begitu alias kontaknya tersinkron. Sebelumnya
           * panggilan seperti ini dibuang diam-diam, yang membuat riwayat
           * panggilan keluar tidak pernah muncul.
           */
          conversationJid =
            counterpartPhoneJid ||
            (await resolveStoredCanonicalJid(sessionId, locallyResolvedJid));
        }
      }

      const callKey = `${sessionId}:${callEvent.id}`;
      const previousCall = activeCalls.get(callKey);
      const callDate = new Date(callEvent.date || Date.now());
      const isNewCallAttempt = callEvent.status === "offer" || !previousCall;
      const isTerminalEvent = ["terminate", "reject", "timeout"].includes(
        callEvent.status,
      );

      /**
       * Riwayat app-state membawa hasil dan durasi final. Bila sudah tersimpan,
       * event yang datang belakangan (mis. `terminate` yang terlambat) tidak
       * boleh menimpanya dengan data yang lebih miskin.
       */
      const storedCall = await findStoredCall(sessionId, callEvent.id);
      const storedAnsweredAt = storedCall?.call?.answeredAt
        ? new Date(storedCall.call.answeredAt)
        : null;

      /**
       * Atribut mentah stanza `terminate` (dibuang Baileys) dapat membawa
       * durasi final panggilan, termasuk panggilan masuk yang diangkat di
       * ponsel utama.
       */
      const rawTerminate = rawCallStanzas.get(`${sessionId}:${callEvent.id}`);
      const stanzaDurationSeconds =
        callEvent.status === "terminate"
          ? Number(
              rawTerminate?.duration ||
                rawTerminate?.audio_duration ||
                rawTerminate?.video_duration ||
                0,
            )
          : 0;

      if (storedCall?.call?.source === "call_log") {
        if (isTerminalEvent) {
          activeCalls.delete(callKey);
        }

        continue;
      }

      const callState = {
        messageId:
          storedCall?.whatsappId ??
          (isNewCallAttempt
            ? `call:${callEvent.id}:${callDate.getTime()}`
            : previousCall.messageId),
        acceptedAt:
          callEvent.status === "accept"
            ? callDate
            : (previousCall?.acceptedAt ?? storedAnsweredAt ?? null),
        isVideo: callEvent.isVideo ?? previousCall?.isVideo ?? false,
      };

      activeCalls.set(callKey, callState);

      /**
       * `terminate` pada panggilan masuk yang diangkat di ponsel utama tiba saat
       * panggilan DIANGKAT, bukan saat selesai. Dicatat sebagai `accept`
       * (berlangsung) sampai riwayat app-state membawa hasil dan durasi final.
       */
      const isIncomingCall =
        !callEvent.isGroup && !isSelfConversation && !isOutgoingCall;
      /**
       * `reason: accepted_elsewhere` pada stanza terminate adalah penanda
       * resmi bahwa panggilan diangkat di perangkat lain (ponsel utama).
       * Setelah itu WhatsApp tidak mengirim kabar apa pun ke perangkat tertaut
       * saat panggilan berakhir; durasinya hanya datang lewat riwayat app-state.
       */
      const isAcceptedElsewhereStanza =
        rawTerminate?.reason === "accepted_elsewhere";
      const isAnsweredElsewhere =
        stanzaDurationSeconds <= 0 &&
        (isAcceptedElsewhereStanza ||
          isAnsweredTerminate({
          status: callEvent.status,
          isIncoming: isIncomingCall,
          isGroup: Boolean(callEvent.isGroup),
          acceptedAt: callState.acceptedAt,
          callDate,
        }));
      const storedStatus = isAnsweredElsewhere ? "accept" : callEvent.status;

      /**
       * Durasi diambil dari stanza bila tersedia. Bila tidak, dihitung dari
       * waktu diangkat (event `accept` atau `terminate` "diangkat" sebelumnya)
       * sampai `terminate` berikutnya.
       */
      const durationSeconds =
        stanzaDurationSeconds > 0
          ? Math.round(stanzaDurationSeconds)
          : callEvent.status === "terminate" &&
              callState.acceptedAt &&
              !isAnsweredElsewhere
            ? Math.max(0, Math.round((callDate - callState.acceptedAt) / 1000))
            : null;
      const answeredAt = isAnsweredElsewhere
        ? callDate.toISOString()
        : (storedCall?.call?.answeredAt ?? null);
      let conversationName = "";

      if (callEvent.isGroup) {
        conversationName = await resolveConversationName(
          session?.socket,
          conversationJid,
        );
      } else {
        const contactNames = await getContactNames(sessionId, [
          conversationJid,
          counterpartJid,
          rawConversationJid,
        ]);

        conversationName = isSelfConversation
          ? session?.name || ""
          : contactNames.get(conversationJid) ||
            contactNames.get(counterpartJid) ||
            contactNames.get(rawConversationJid) ||
            "";
      }

      const sessionUserJid = toWhatsappJid(session?.phoneNumber || "");
      const isFromMe = isSelfConversation || isOutgoingCall;
      const canonicalCallerJid = isFromMe
        ? sessionUserJid
        : callerSessionEntry
          ? toWhatsappJid(callerSessionEntry[1].phoneNumber)
          : await resolveStoredCanonicalJid(
              sessionId,
              callEvent.callerPn || callEvent.from || conversationJid,
            );
      const call = {
        id: callEvent.id,
        status: storedStatus,
        isVideo: callState.isVideo,
        isGroup: Boolean(callEvent.isGroup),
        durationSeconds,
        answeredAt,
        answeredElsewhere:
          isAnsweredElsewhere || Boolean(storedCall?.call?.answeredElsewhere),
        source: "event",
      };
      const chatMessage = {
        id: callState.messageId,
        jid: conversationJid,
        sender: extractNumberFromJid(canonicalCallerJid),
        message: callState.isVideo ? "Video call" : "Voice call",
        name: isFromMe ? "" : conversationName,
        conversationName,
        messageType: "call",
        media: null,
        replyTo: null,
        call,
        fromMe: isFromMe,
        sentAt: callDate.toISOString(),
        receivedAt: new Date().toISOString(),
      };

      await addChatMessage(sessionId, conversationJid, chatMessage);
      await publishChatUpdate(sessionId, chatMessage);

      if (isAnsweredElsewhere) {
        trackAnsweredElsewhereCall(sessionId, callEvent.id);
      }

      if (!callEvent.isGroup && callerSessionEntry) {
        const [callerSessionId, callerSession] = callerSessionEntry;
        const receiverJid = sessionUserJid;
        const callerContactNames = await getContactNames(callerSessionId, [
          receiverJid,
        ]);
        const receiverName =
          callerContactNames.get(receiverJid) || session?.name || "";

        for (const identityJid of getSessionIdentityJids(session)) {
          if (identityJid.endsWith("@lid")) {
            await registerJidAlias(
              callerSessionId,
              identityJid,
              receiverJid,
              receiverName,
            );
          }
        }

        /**
         * Salinan untuk sesi lawan bicara yang juga dikelola service ini.
         * Arahnya selalu kebalikan dari catatan sesi ini: panggilan yang kita
         * terima berarti panggilan keluar bagi mereka, dan sebaliknya.
         */
        const callerChatMessage = {
          ...chatMessage,
          jid: receiverJid,
          sender: isFromMe
            ? session?.phoneNumber || ""
            : callerSession.phoneNumber,
          name: isFromMe ? receiverName : "",
          conversationName: receiverName,
          fromMe: !isFromMe,
        };

        await addChatMessage(callerSessionId, receiverJid, callerChatMessage);
        await publishChatUpdate(callerSessionId, callerChatMessage);
      }

      if (isTerminalEvent) {
        activeCalls.delete(callKey);
        rawCallStanzas.delete(callKey);
      }
    }
  };
};

/**
 * Panggilan yang diangkat di perangkat lain dan masih menunggu durasi final.
 * Selama ada, app-state disinkronkan berkala agar riwayat panggilan dari
 * ponsel (yang membawa durasi) segera masuk lewat `callLogAction`.
 */
const pendingCallLogs = new Map();
const CALL_LOG_RESYNC_INTERVAL_MS = 45 * 1000;
const CALL_LOG_RESYNC_MAX_MS = 2 * 60 * 60 * 1000;
const CALL_LOG_COLLECTIONS = ["regular_low", "regular", "regular_high"];

const trackAnsweredElsewhereCall = (sessionId, callId) => {
  const pending = pendingCallLogs.get(sessionId) ?? {
    callIds: new Map(),
    timer: null,
  };

  pending.callIds.set(callId, Date.now());
  pendingCallLogs.set(sessionId, pending);

  if (pending.timer) {
    return;
  }

  pending.timer = setInterval(async () => {
    const session = sessions.get(sessionId);

    for (const [pendingCallId, startedAt] of pending.callIds) {
      const storedCall = await findStoredCall(sessionId, pendingCallId).catch(
        () => null,
      );
      const isResolved =
        storedCall?.call?.source === "call_log" ||
        storedCall?.call?.durationSeconds > 0;

      if (isResolved || Date.now() - startedAt > CALL_LOG_RESYNC_MAX_MS) {
        pending.callIds.delete(pendingCallId);
      }
    }

    if (pending.callIds.size === 0 || session?.status !== "open") {
      clearInterval(pending.timer);
      pendingCallLogs.delete(sessionId);
      return;
    }

    try {
      await session.socket.resyncAppState(CALL_LOG_COLLECTIONS, false);
    } catch (error) {
      logger.warn(
        { err: error?.message, sessionId },
        "Gagal sinkron app-state untuk riwayat panggilan",
      );
    }
  }, CALL_LOG_RESYNC_INTERVAL_MS);
};

/**
 * Atribut mentah stanza panggilan per `sessionId:callId`. Baileys hanya
 * meneruskan sebagian atribut ke event `call`; durasi dan alasan berakhir
 * dibaca langsung dari node di sini.
 */
const rawCallStanzas = new Map();

const captureRawCallStanza = (sessionId, node) => {
  const [infoChild] = getAllBinaryNodeChildren(node) || [];
  const callId = infoChild?.attrs?.["call-id"];

  if (!callId || infoChild.tag !== "terminate") {
    return;
  }

  rawCallStanzas.set(`${sessionId}:${callId}`, { ...infoChild.attrs });

  logger.info(
    { sessionId, callId, attrs: infoChild.attrs },
    "Stanza terminate panggilan diterima",
  );
};

/**
 * Memetakan `CallLogRecord.CallResult` ke status panggilan yang dipakai di
 * seluruh aplikasi. Nilai dapat tiba sebagai angka (hasil dekode protobuf)
 * maupun nama enum, sehingga keduanya dipetakan.
 */
const CALL_RESULT_STATUS = {
  0: "terminate",
  1: "reject",
  2: "timeout",
  3: "accept",
  4: "timeout",
  5: "terminate",
  6: "timeout",
  7: "offer",
  8: "timeout",
  9: "timeout",
  10: "accept",
  CONNECTED: "terminate",
  REJECTED: "reject",
  CANCELLED: "timeout",
  ACCEPTEDELSEWHERE: "accept",
  MISSED: "timeout",
  INVALID: "terminate",
  UNAVAILABLE: "timeout",
  UPCOMING: "offer",
  FAILED: "timeout",
  ABANDONED: "timeout",
  ONGOING: "accept",
};

/**
 * Batas usia riwayat panggilan yang ikut disimpan. Sinkronisasi app-state
 * pertama membawa riwayat panjang; tanpa batas ini percakapan lama akan
 * dibangkitkan kembali hanya karena pernah ada panggilan di dalamnya.
 */
const CALL_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Mengubah nilai number/Long protobuf menjadi number biasa. */
const toPlainNumber = (value) => {
  if (value === null || value === undefined) {
    return 0;
  }

  return typeof value === "number"
    ? value
    : (value.toNumber?.() ?? Number(value));
};

/**
 * Mencatat satu entri riwayat panggilan dari app-state WhatsApp.
 *
 * Ini satu-satunya sumber yang memuat panggilan KELUAR, karena stanza `call`
 * hanya dikirim WhatsApp untuk panggilan masuk. Record-nya juga lebih
 * tepercaya daripada event langsung: arah dan durasi sudah final, sehingga
 * dipakai untuk memperbaiki baris yang mungkin sudah dibuat event `call`.
 */
const createCallLogHandler = (sessionId) => {
  return async ({ record: callLogRecord, index }) => {
    const session = sessions.get(sessionId);
    const callId = callLogRecord.callId;

    logger.info(
      {
        sessionId,
        callId,
        isIncoming: callLogRecord.isIncoming,
        callCreatorJid: callLogRecord.callCreatorJid,
        participantCount: callLogRecord.participants?.length ?? 0,
        index,
      },
      "Riwayat panggilan app-state diterima",
    );

    if (!callId) {
      return;
    }

    const startedAtMs = toPlainNumber(callLogRecord.startTime) * 1000;
    const callDate = startedAtMs ? new Date(startedAtMs) : new Date();

    if (Date.now() - callDate.getTime() > CALL_LOG_MAX_AGE_MS) {
      return;
    }

    const isIncoming = Boolean(callLogRecord.isIncoming);
    const isGroup = Boolean(callLogRecord.groupJid);
    const participantJids = (callLogRecord.participants || [])
      .map((participant) => participant?.userJid)
      .filter(Boolean);

    /**
     * JID pada index mutasi dipakai sebagai cadangan, karena `participants`
     * kerap kosong untuk panggilan satu lawan satu.
     */
    const indexJids = index.filter(
      (indexEntry) =>
        typeof indexEntry === "string" &&
        (indexEntry.endsWith("@s.whatsapp.net") || indexEntry.endsWith("@lid")),
    );

    /**
     * Lawan bicara: saat menerima, si pembuat panggilan; saat menelepon,
     * peserta mana pun yang bukan identitas sesi ini.
     */
    const counterpartCandidates = (
      isGroup
        ? [callLogRecord.groupJid]
        : isIncoming
          ? [callLogRecord.callCreatorJid, ...participantJids, ...indexJids]
          : [...participantJids, ...indexJids]
    ).filter(
      /**
       * Identitas sesi sendiri disaring untuk kedua arah. Pada panggilan masuk,
       * peserta/index juga memuat LID kita; tanpa saringan ini LID tersebut
       * terdaftar sebagai alias nomor penelepon.
       */
      (candidateJid) =>
        candidateJid &&
        (isGroup || !isSessionIdentityJid(session, candidateJid)),
    );

    const counterpartJid = counterpartCandidates[0];

    if (!counterpartJid) {
      logger.warn(
        { sessionId, callId, isIncoming },
        "Riwayat panggilan dilewati karena lawan bicara tidak dikenali",
      );

      return;
    }

    const counterpartPhoneJid = counterpartCandidates.find((candidateJid) =>
      candidateJid?.endsWith("@s.whatsapp.net"),
    );

    if (counterpartPhoneJid) {
      for (const candidateJid of counterpartCandidates) {
        if (candidateJid?.endsWith("@lid")) {
          await registerJidAlias(
            sessionId,
            normalizeIdentityJid(candidateJid),
            counterpartPhoneJid,
          );
        }
      }
    }

    const conversationJid = isGroup
      ? counterpartJid
      : counterpartPhoneJid ||
        (await resolveStoredCanonicalJid(
          sessionId,
          resolveCanonicalJid({ remoteJid: counterpartJid }),
        ));

    const contactNames = await getContactNames(sessionId, [
      conversationJid,
      counterpartJid,
    ]);
    const conversationName = isGroup
      ? await resolveConversationName(session?.socket, conversationJid)
      : contactNames.get(conversationJid) ||
        contactNames.get(counterpartJid) ||
        "";

    const durationSeconds = toPlainNumber(callLogRecord.duration);
    const isVideo = Boolean(callLogRecord.isVideo);

    /**
     * Pakai kembali id pesan yang sudah ada bila panggilan ini pernah tercatat
     * dari event `call`, agar tidak muncul dua baris untuk satu panggilan.
     */
    const existingMessageId = await findCallMessageId(sessionId, callId);

    const chatMessage = {
      id: existingMessageId || `call:${callId}:${callDate.getTime()}`,
      jid: conversationJid,
      sender: isIncoming
        ? extractNumberFromJid(conversationJid)
        : session?.phoneNumber || "",
      message: isVideo ? "Video call" : "Voice call",
      name: isIncoming ? conversationName : "",
      conversationName,
      messageType: "call",
      media: null,
      replyTo: null,
      call: {
        id: callId,
        status: CALL_RESULT_STATUS[callLogRecord.callResult] || "terminate",
        isVideo,
        isGroup,
        durationSeconds: durationSeconds > 0 ? durationSeconds : null,
        source: "call_log",
      },
      fromMe: !isIncoming,
      sentAt: callDate.toISOString(),
      receivedAt: new Date().toISOString(),
    };

    await addChatMessage(sessionId, conversationJid, chatMessage);
    await publishChatUpdate(sessionId, chatMessage);

    logger.info(
      { sessionId, callId, isIncoming, durationSeconds },
      "Riwayat panggilan dari app-state dicatat",
    );
  };
};

/**
 * Memetakan kode status pesan Baileys menjadi label yang mudah dibaca.
 * Status 2 (server ack/centang satu) berarti pesan baru sampai server WhatsApp,
 * sedangkan 3 (delivery ack/centang dua) berarti pesan sampai ke perangkat
 * penerima. Bila status mentok di 2, pesan tidak benar-benar terkirim.
 */
const MESSAGE_STATUS_LABEL = {
  0: "error",
  1: "pending",
  2: "server-ack",
  3: "delivered",
  4: "read",
  5: "played",
};

/**
 * Menangani pembaruan status pesan keluar (centang) dari WhatsApp. Berguna
 * untuk mengetahui apakah pesan benar-benar sampai ke penerima atau hanya
 * diterima server, karena `sendMessage` yang sukses belum menjamin pengiriman.
 */
/**
 * Mengurai satu entri kontak Baileys menjadi seluruh varian JID-nya beserta
 * nama tampilannya.
 *
 * `contact.name` adalah nama yang disimpan pengguna di buku kontak perangkat
 * utama, sedangkan `contact.notify` adalah username WhatsApp yang dipilih
 * sendiri oleh pemilik nomor. Keduanya dibedakan agar username tidak pernah
 * menimpa nama kontak yang sudah tersimpan.
 */
const parseContactEntry = (contact) => {
  const savedName = (contact.name || contact.verifiedName || "").trim();
  const pushName = (contact.notify || "").trim();

  const phoneJid = [contact.id, contact.phoneNumber, contact.pn].find((jid) =>
    jid?.endsWith("@s.whatsapp.net"),
  );
  const lidJid = [contact.id, contact.lid].find((jid) => jid?.endsWith("@lid"));

  return {
    savedName,
    displayName: savedName || pushName,
    isFallbackName: !savedName,
    phoneJid,
    lidJid,
    /**
     * WhatsApp memakai `@lid` maupun nomor telepon untuk kontak yang sama.
     * Nama disimpan di bawah semua varian agar pencarian nama tidak gagal
     * hanya karena pemanggil memegang varian JID yang berbeda.
     */
    jids: Array.from(new Set([contact.id, phoneJid, lidJid].filter(Boolean))),
  };
};

const createContactHandler = (sessionId) => {
  return async (contacts) => {
    const contactEntries = contacts.map(parseContactEntry);

    await upsertContactNames(
      sessionId,
      contactEntries.flatMap((contactEntry) =>
        contactEntry.displayName
          ? contactEntry.jids.map((jid) => ({
              jid,
              name: contactEntry.displayName,
              isFallbackName: contactEntry.isFallbackName,
            }))
          : [],
      ),
    );

    for (const contactEntry of contactEntries) {
      if (contactEntry.phoneJid && contactEntry.lidJid) {
        await registerJidAlias(
          sessionId,
          contactEntry.lidJid,
          contactEntry.phoneJid,
          contactEntry.displayName,
        );
      }

      if (contactEntry.savedName) {
        for (const jid of contactEntry.jids) {
          await updateConversationName(sessionId, jid, contactEntry.savedName);
        }
      }
    }
  };
};

const createMessageStatusHandler = (sessionId) => {
  return (updates) => {
    for (const { key, update } of updates) {
      if (typeof update?.status === "undefined") {
        continue;
      }

      logger.info(
        {
          sessionId,
          messageId: key?.id,
          remoteJid: key?.remoteJid,
          status: MESSAGE_STATUS_LABEL[update.status] || update.status,
        },
        "Status pengiriman pesan diperbarui",
      );
    }
  };
};

/**
 * Menangani tanda terima baca/view pada story (status@broadcast).
 * Saat seseorang melihat status yang diunggah oleh akun ini, Baileys
 * memancarkan event message-receipt.update.
 */
const createStoryReceiptHandler = (sessionId) => {
  return async (receiptUpdates) => {
    for (const { key, receipt } of receiptUpdates) {
      const isStatusMessage =
        key?.remoteJid === "status@broadcast" ||
        key?.remoteJid?.endsWith("@broadcast");

      if (!isStatusMessage) {
        continue;
      }

      const whatsappId = key?.id;
      const actorJid = receipt?.userJid;

      if (!whatsappId || !actorJid) {
        continue;
      }

      try {
        await recordStoryView(sessionId, whatsappId, actorJid);
      } catch (error) {
        logger.error(
          { err: error?.message, sessionId, whatsappId, actorJid },
          "Gagal mencatat view story",
        );
      }
    }
  };
};

/**
 * Menangani reaksi emoji pada story (status@broadcast).
 * Saat seseorang memberi reaksi atau mencabut reaksi pada story,
 * Baileys memancarkan event messages.reaction.
 */
const createStoryReactionHandler = (sessionId) => {
  return async (reactions) => {
    for (const { key, reaction } of reactions) {
      const isStatusMessage =
        key?.remoteJid === "status@broadcast" ||
        key?.remoteJid?.endsWith("@broadcast");

      if (!isStatusMessage) {
        continue;
      }

      const whatsappId = key?.id;

      if (!whatsappId) {
        continue;
      }

      const actorJid =
        reaction?.key?.participant ||
        reaction?.key?.remoteJid ||
        key?.participant;

      if (!actorJid) {
        continue;
      }

      const contactNames = await getContactNames(sessionId, [actorJid]);
      const actorName = contactNames.get(actorJid) || "";
      const hasReaction = Boolean(reaction?.text);

      try {
        await recordStoryReaction(
          sessionId,
          whatsappId,
          actorJid,
          actorName,
          hasReaction,
        );
      } catch (error) {
        logger.error(
          { err: error?.message, sessionId, whatsappId, actorJid },
          "Gagal mencatat reaksi story",
        );
      }
    }
  };
};

/**
 * Menangani pembaruan status koneksi untuk sebuah sesi, termasuk
 * menampilkan QR code, melakukan reconnect otomatis, dan
 * memulihkan sesi secara otomatis saat terjadi logout.
 */
const createConnectionUpdateHandler = (sessionId, ownerSocket) => {
  return async (update) => {
    const { connection, lastDisconnect, qr } = update;

    const session = sessions.get(sessionId);

    if (!session) {
      return;
    }

    /**
     * Abaikan event dari socket lama. Saat reconnect, socket lama dapat
     * mengirim event `close` setelah socket baru dibuat; tanpa penjaga ini
     * event tersebut akan memicu reconnect berulang tanpa henti.
     */
    if (session.socket !== ownerSocket) {
      return;
    }

    if (qr) {
      session.status = "qr";

      logger.info({ sessionId }, "QR code diterima, silakan scan");

      try {
        session.qrDataUrl = await QRCode.toDataURL(qr);
      } catch (error) {
        logger.error(
          { err: error?.message, sessionId },
          "Gagal mengubah QR code menjadi data URL",
        );
      }

      await publishSessionUpdate(sessionId, getSessionStatus(sessionId));
    }

    if (connection === "open") {
      const previousPhoneNumber = session.phoneNumber;
      const connectedPhoneNumber = extractNumberFromJid(
        session.socket?.user?.id || "",
      );

      if (
        previousPhoneNumber &&
        connectedPhoneNumber &&
        previousPhoneNumber !== connectedPhoneNumber
      ) {
        await clearSessionChatCache(sessionId);
      }

      clearReconnectState(sessionId);

      session.status = "open";
      session.qrDataUrl = null;
      session.phoneNumber = connectedPhoneNumber;
      session.identityJids = Array.from(
        new Set(
          [
            ...(session.identityJids || []),
            session.socket?.user?.id,
            session.socket?.user?.lid,
          ].filter(Boolean),
        ),
      );
      session.name =
        session.socket?.user?.name || session.socket?.user?.notify || "";
      session.connectedAt = new Date().toISOString();

      logger.info(
        { sessionId, phoneNumber: session.phoneNumber },
        "Koneksi WhatsApp tersambung",
      );

      await detectDuplicateSessions(sessionId, session.phoneNumber);

      /**
       * Tegaskan status offline agar ponsel utama tetap menerima notifikasi.
       */
      await session.socket?.sendPresenceUpdate("unavailable").catch(() => {});

      /**
       * Bersihkan alias yang keliru memetakan identitas akun sendiri ke nomor
       * lain (sisa bug panggilan masuk), yang membuat story sendiri bernama
       * penelepon.
       */
      await removeJidAliases(
        sessionId,
        (session.identityJids || [])
          .filter((identityJid) => identityJid.includes("@lid"))
          .map(normalizeIdentityJid),
      ).catch((error) =>
        logger.warn({ err: error?.message, sessionId }, "Gagal membersihkan alias identitas sendiri"),
      );

      await publishSessionUpdate(sessionId, getSessionStatus(sessionId));
    }

    if (connection === "close") {
      session.status = "close";
      session.qrDataUrl = null;

      const statusCode = lastDisconnect?.error?.output?.statusCode;

      /**
       * QR habis tanpa pernah di-scan: jangan reconnect di latar belakang.
       * Tanpa ini sesi yang ditinggalkan terus membuat QR baru selamanya.
       * Pairing dimulai lagi saat pengguna membuka dialog QR
       * (`resumePairingIfIdle`).
       */
      if (
        statusCode === DisconnectReason.timedOut &&
        !ownerSocket.authState?.creds?.me?.id
      ) {
        clearReconnectState(sessionId);
        session.pairingIdle = true;

        logger.info({ sessionId }, "QR kedaluwarsa tanpa di-scan, pairing dihentikan");

        await publishSessionUpdate(sessionId, getSessionStatus(sessionId));

        return;
      }

      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      logger.warn(
        { sessionId, statusCode, shouldReconnect },
        "Koneksi WhatsApp terputus",
      );

      await publishSessionUpdate(sessionId, getSessionStatus(sessionId));

      if (shouldReconnect) {
        scheduleReconnect(sessionId);
      } else {
        logger.error(
          { sessionId },
          "Perangkat ter-logout. Menghapus auth tanpa menghapus cache chat...",
        );

        clearReconnectState(sessionId);

        session.phoneNumber = null;
        session.name = null;
        session.connectedAt = null;
        removeSessionAuthFolder(sessionId);

        scheduleReconnect(sessionId);
      }
    }
  };
};

/**
 * Menghapus folder auth milik sebuah sesi dari disk.
 */
const removeSessionAuthFolder = (sessionId) => {
  const authFolder = getSessionAuthFolder(sessionId);

  try {
    if (fs.existsSync(authFolder)) {
      fs.rmSync(authFolder, { recursive: true, force: true });
    }
  } catch (error) {
    logger.error(
      { err: error?.message, sessionId },
      "Gagal menghapus folder sesi",
    );
  }
};

/**
 * Mendeteksi sesi lain yang sudah memakai nomor WhatsApp yang sama. Alih-alih
 * langsung logout sesi lama, sesi baru ditandai `pendingDuplicate` sehingga
 * frontend dapat meminta konfirmasi apakah ingin melanjutkan (logout sesi lama)
 * atau membatalkan.
 */
const detectDuplicateSessions = async (currentSessionId, phoneNumber) => {
  if (!phoneNumber) {
    return;
  }

  const conflictingSessionIds = [];

  for (const [otherSessionId, otherSession] of sessions.entries()) {
    if (otherSessionId === currentSessionId) {
      continue;
    }

    if (otherSession.phoneNumber === phoneNumber) {
      conflictingSessionIds.push(otherSessionId);
    }
  }

  if (conflictingSessionIds.length === 0) {
    return;
  }

  const session = sessions.get(currentSessionId);

  if (session) {
    session.pendingDuplicate = { phoneNumber, conflictingSessionIds };
  }

  logger.warn(
    { currentSessionId, conflictingSessionIds, phoneNumber },
    "Nomor WhatsApp sama terdeteksi, menunggu konfirmasi pengguna",
  );
};

/**
 * Melanjutkan sesi yang menunggu konfirmasi duplikat: logout seluruh sesi lama
 * dengan nomor yang sama lalu membersihkan status pending.
 */
export const confirmDuplicateSession = async (
  sessionId,
  permittedSessionIds,
) => {
  const session = sessions.get(sessionId);

  if (!session?.pendingDuplicate) {
    return null;
  }

  const permittedSessionIdSet = new Set(permittedSessionIds);
  const deletedSessionIds = [];
  const { conflictingSessionIds } = session.pendingDuplicate;

  for (const otherSessionId of conflictingSessionIds) {
    if (permittedSessionIdSet.has(otherSessionId)) {
      await deleteSession(otherSessionId);
      deletedSessionIds.push(otherSessionId);
    }
  }

  session.pendingDuplicate = null;

  await publishSessionUpdate(sessionId, getSessionStatus(sessionId));

  return deletedSessionIds;
};

/**
 * Membatalkan sesi yang menunggu konfirmasi duplikat: sesi baru dihapus dan
 * sesi lama dengan nomor yang sama tetap aktif.
 */
export const cancelDuplicateSession = async (sessionId) => {
  const session = sessions.get(sessionId);

  if (!session?.pendingDuplicate) {
    return false;
  }

  await deleteSession(sessionId);

  return true;
};

/**
 * Membuat pembungkus handler yang menjalankan event secara berurutan melalui
 * satu antrean serial. Handler yang dibungkus dengan pembungkus yang sama
 * berbagi antrean yang sama.
 */
const createSessionEventQueue = (sessionId, queueName) => {
  const enqueue = createSerialQueue((error) => {
    logger.error(
      { err: error?.message, sessionId, queueName },
      "Handler event WhatsApp gagal, event dilewati",
    );
  });

  return (handler) => (payload) => {
    enqueue(() => handler(payload));
  };
};

/**
 * Membuat atau memulai ulang sebuah sesi WhatsApp berdasarkan sessionId.
 * Sesi disimpan persisten di folder masing-masing sehingga restart
 * kontainer tidak memaksa logout.
 */
export const startSession = async (sessionId) => {
  if (startingSessions.has(sessionId)) {
    return sessions.get(sessionId)?.socket || null;
  }

  startingSessions.add(sessionId);

  try {
    const authFolder = getSessionAuthFolder(sessionId);

    const { state, saveCreds } = await useMultiFileAuthState(authFolder);

    const { version } = await fetchLatestBaileysVersion();

    /**
     * Logger socket disadap agar mutasi app-state `callLogAction` — satu-satunya
     * sumber riwayat panggilan KELUAR — bisa ditangkap. Lihat `callLogTap.js`.
     */
    const socketLogger = createCallLogTappedLogger(
      logger,
      createCallLogHandler(sessionId),
    );

    const socket = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger),
      },
      logger: socketLogger,
      printQRInTerminal: false,
      /**
       * Perangkat tertaut tidak boleh mengumumkan diri "online". Selama ada
       * perangkat online, WhatsApp menahan notifikasi pesan di ponsel utama.
       */
      markOnlineOnConnect: false,
      syncFullHistory: true,
      shouldSyncHistoryMessage: () => true,
      getMessage: async () => undefined,
    });

    const existingSession = sessions.get(sessionId);

    sessions.set(sessionId, {
      socket,
      status: existingSession?.status || "connecting",
      qrDataUrl: existingSession?.qrDataUrl || null,
      phoneNumber: existingSession?.phoneNumber || null,
      name: existingSession?.name || null,
      connectedAt: existingSession?.connectedAt || null,
      identityJids: [
        state.creds?.me?.id,
        state.creds?.me?.lid,
        ...(existingSession?.identityJids || []),
      ].filter(Boolean),
    });

    /**
     * Setiap kelompok event diproses lewat antrean serialnya sendiri. Antrean
     * membatasi jumlah query bersamaan per sesi (mencegah pool koneksi habis
     * saat sinkronisasi awal) dan memastikan error di handler hanya dicatat,
     * tidak menjadi unhandled rejection yang mematikan seluruh service.
     * Kontak memakai satu antrean untuk upsert & update agar urutannya terjaga.
     */
    const connectionQueue = createSessionEventQueue(sessionId, "connection");
    const messageQueue = createSessionEventQueue(sessionId, "messages");
    const contactQueue = createSessionEventQueue(sessionId, "contacts");
    const callQueue = createSessionEventQueue(sessionId, "calls");
    const storyQueue = createSessionEventQueue(sessionId, "stories");

    socket.ev.on("creds.update", saveCreds);
    socket.ev.on(
      "connection.update",
      connectionQueue(createConnectionUpdateHandler(sessionId, socket)),
    );
    const incomingMessageHandler = createIncomingMessageHandler(sessionId);

    socket.ev.on("messages.upsert", messageQueue(incomingMessageHandler));
    /**
     * History sync saat perangkat baru ditautkan membawa story kontak yang
     * dibuat sebelum penautan; hanya story aktif yang diambil darinya.
     */
    socket.ev.on(
      "messaging-history.set",
      messageQueue(({ messages }) =>
        incomingMessageHandler({ messages, type: "append" }),
      ),
    );
    socket.ev.on(
      "contacts.upsert",
      contactQueue(createContactHandler(sessionId)),
    );
    socket.ev.on(
      "contacts.update",
      contactQueue(createContactHandler(sessionId)),
    );
    socket.ws.on("CB:call", (node) => captureRawCallStanza(sessionId, node));
    socket.ev.on("call", callQueue(createCallHandler(sessionId)));
    socket.ev.on("messages.update", createMessageStatusHandler(sessionId));
    socket.ev.on(
      "message-receipt.update",
      storyQueue(createStoryReceiptHandler(sessionId)),
    );
    socket.ev.on(
      "messages.reaction",
      storyQueue(createStoryReactionHandler(sessionId)),
    );

    return socket;
  } finally {
    startingSessions.delete(sessionId);
  }
};

/**
 * Apakah sesi pernah ditautkan ke ponsel. Membaca kredensial socket aktif,
 * atau file `creds.json` bila sesi belum dimuat ke memori.
 */
export const isSessionPaired = (sessionId) => {
  const socketCreds = sessions.get(sessionId)?.socket?.authState?.creds;

  if (socketCreds) {
    return Boolean(socketCreds.me?.id);
  }

  try {
    const credsPath = path.join(getSessionAuthFolder(sessionId), "creds.json");

    if (!fs.existsSync(credsPath)) {
      return false;
    }

    return Boolean(JSON.parse(fs.readFileSync(credsPath, "utf8"))?.me?.id);
  } catch {
    return false;
  }
};

/**
 * Memulai ulang pairing untuk sesi yang QR-nya sempat kedaluwarsa, dipanggil
 * saat pengguna kembali membuka dialog QR. Tidak melakukan apa-apa bila sesi
 * sedang berjalan atau sedang menunggu reconnect.
 */
export const resumePairingIfIdle = async (sessionId) => {
  const session = sessions.get(sessionId);

  if (!session?.pairingIdle) {
    return;
  }

  session.pairingIdle = false;
  session.status = "connecting";
  session.qrDataUrl = null;

  await startSession(sessionId);
};

/**
 * Mengembalikan status sesi terkini beserta QR code bila tersedia.
 * Mengembalikan null jika sesi belum pernah dibuat.
 */
export const getSessionStatus = (sessionId) => {
  const session = sessions.get(sessionId);

  if (!session) {
    return null;
  }

  return {
    status: session.status,
    isReady: session.status === "open",
    qr: session.status === "open" ? null : session.qrDataUrl,
    pendingDuplicate: session.pendingDuplicate
      ? {
          phoneNumber: session.pendingDuplicate.phoneNumber,
          conflictingSessionIds: session.pendingDuplicate.conflictingSessionIds,
        }
      : null,
    user:
      session.status === "open"
        ? {
            phoneNumber: session.phoneNumber || null,
            name: session.name || null,
            connectedAt: session.connectedAt || null,
          }
        : null,
  };
};

/**
 * Mengambil URL foto profil (user atau grup) secara on-demand. WhatsApp
 * memberi URL yang bisa berubah, sehingga tidak di-cache. Mengembalikan null
 * bila kontak tidak punya foto, privasi tertutup, atau sesi belum siap.
 */
export const fetchProfilePicture = async (sessionId, jid) => {
  const session = sessions.get(sessionId);

  if (!session || session.status !== "open" || !jid) {
    return null;
  }

  try {
    return (await session.socket.profilePictureUrl(jid, "image")) || null;
  } catch (error) {
    logger.debug(
      { err: error?.message, sessionId, jid },
      "Foto profil tidak tersedia",
    );

    return null;
  }
};

/**
 * Mengambil nama (subject) grup langsung dari WhatsApp. Dipakai untuk grup
 * yang barisnya sudah tidak ada di cache, mis. chat grup yang disembunyikan.
 * Mengembalikan string kosong bila sesi belum siap atau grup tak dapat diakses.
 */
export const fetchGroupSubject = async (sessionId, groupJid) => {
  const session = sessions.get(sessionId);

  if (!session || session.status !== "open" || !groupJid?.endsWith("@g.us")) {
    return "";
  }

  try {
    const metadata = await session.socket.groupMetadata(groupJid);

    return metadata?.subject?.trim() || "";
  } catch (error) {
    logger.debug(
      { err: error?.message, sessionId, groupJid },
      "Nama grup tidak dapat diambil",
    );

    return "";
  }
};

/**
 * Mengembalikan ringkasan seluruh sesi yang sedang dikelola.
 */
export const getAllSessions = () => {
  const summaries = [];

  for (const [sessionId, session] of sessions.entries()) {
    summaries.push({
      sessionId,
      status: session.status,
      isReady: session.status === "open",
      phoneNumber: session.phoneNumber || null,
      name: session.name || null,
      connectedAt: session.connectedAt || null,
    });
  }

  return summaries;
};

/**
 * Mengirim pesan teks dari sebuah sesi ke nomor target.
 * Nomor target divalidasi terlebih dahulu apakah terdaftar di WhatsApp.
 * Jika `simulateTyping` bernilai true, status "composing" akan dikirimkan
 * ke target dan pengiriman pesan akan ditunda selama `typingDelay` ms
 * (atau durasi dinamis jika tidak ditentukan) untuk mensimulasikan ketikan manusia.
 */
export const sendTextMessage = async ({
  sessionId,
  target,
  message,
  simulateTyping = false,
  typingDelay,
}) => {
  const session = sessions.get(sessionId);

  if (!session || session.status !== "open") {
    throw new Error(
      "Sesi WhatsApp belum siap, silakan scan QR terlebih dahulu",
    );
  }

  const { socket } = session;

  const jid = toWhatsappJid(target);

  const [registeredNumber] = await socket.onWhatsApp(jid);

  if (!registeredNumber?.exists) {
    const notRegisteredError = new Error(
      "Nomor target tidak terdaftar whatsapp",
    );
    notRegisteredError.statusCode = 400;
    throw notRegisteredError;
  }

  const recipientJid = registeredNumber.jid || jid;

  // Jalankan simulasi mengetik jika diminita
  if (simulateTyping) {
    try {
      await socket.presenceSubscribe(recipientJid);
      await socket.sendPresenceUpdate("composing", recipientJid);

      // Hitung delay: gunakan nilai yang diberikan atau kalkulasi dinamis (20ms/karakter, maks 3 detik)
      const delayMs =
        typeof typingDelay === "number" && typingDelay >= 0
          ? typingDelay
          : Math.min(Math.max(message.length * 20, 1000), 3000);

      await new Promise((resolve) => setTimeout(resolve, delayMs));
    } catch (error) {
      logger.warn(
        { err: error?.message, sessionId, recipientJid },
        "Gagal mengirim presence update saat simulasi mengetik (pesan tetap dikirim)",
      );
    }
  }

  const sentMessage = await socket.sendMessage(recipientJid, { text: message });
  const sentAt = convertUnixToIso(sentMessage?.messageTimestamp);

  if (simulateTyping) {
    /**
     * Akhiri indikator mengetik dan kembali offline, agar sesi tidak tetap
     * "online" dan menahan notifikasi di ponsel utama.
     */
    await socket.sendPresenceUpdate("paused", recipientJid).catch(() => {});
    await socket.sendPresenceUpdate("unavailable").catch(() => {});
  }

  const chatMessage = {
    id: sentMessage?.key?.id,
    jid: recipientJid,
    sender: session.phoneNumber,
    message,
    name: "",
    messageType: "text",
    media: null,
    fromMe: true,
    sentAt,
    receivedAt: new Date().toISOString(),
  };

  await addChatMessage(sessionId, recipientJid, chatMessage);
  await publishChatUpdate(sessionId, chatMessage);

  logger.info(
    { sessionId, recipientJid, messageId: sentMessage?.key?.id || null },
    "Pesan teks dikirim ke WhatsApp (menunggu ack pengiriman)",
  );

  return {
    messageId: sentMessage?.key?.id || null,
  };
};

/**
 * Mengirim status presence (mis. "composing"/sedang mengetik) dari sebuah sesi
 * ke nomor target. WhatsApp memerlukan subscribe presence terlebih dahulu agar
 * indikator tampil andal di perangkat penerima. Indikator "composing" hilang
 * otomatis saat pesan berikutnya terkirim, jadi pengiriman "paused" opsional.
 */
export const sendPresence = async ({ sessionId, target, presence }) => {
  const session = sessions.get(sessionId);

  if (!session || session.status !== "open") {
    throw new Error(
      "Sesi WhatsApp belum siap, silakan scan QR terlebih dahulu",
    );
  }

  const { socket } = session;

  const jid = toWhatsappJid(target);

  await socket.presenceSubscribe(jid);

  await socket.sendPresenceUpdate(presence, jid);
};

/**
 * Melakukan logout sesi, menutup socket, lalu menghapus
 * folder auth-nya sehingga sesi benar-benar bersih.
 */
export const deleteSession = async (sessionId) => {
  const session = sessions.get(sessionId);

  /**
   * Sesi dihapus dari map terlebih dahulu agar event "close" akibat
   * proses logout tidak memicu reconnect atau restart otomatis.
   */
  sessions.delete(sessionId);
  clearReconnectState(sessionId);
  await clearSessionChatCache(sessionId);

  if (session?.socket) {
    try {
      await session.socket.logout();
    } catch (error) {
      logger.warn(
        { err: error?.message, sessionId },
        "Gagal logout socket, melanjutkan pembersihan",
      );
    }
  }

  removeSessionAuthFolder(sessionId);

  /**
   * Sesi sudah dihapus dari memori sehingga getSessionStatus mengembalikan
   * null. Kirim payload status eksplisit agar frontend dapat mereset tampilan.
   */
  await publishSessionUpdate(sessionId, {
    status: "deleted",
    isReady: false,
    qr: null,
    user: null,
  });
};

/**
 * Memulihkan seluruh sesi yang tersimpan saat server dijalankan.
 * Memindai subfolder di dalam folder auth dasar lalu menyambungkan
 * ulang setiap sesi agar jadwal AutoFlow tetap berjalan tanpa scan ulang.
 */
export const restoreSessions = async () => {
  if (!fs.existsSync(env.authFolder)) {
    logger.info("Belum ada folder sesi, melewati proses restore");
    return;
  }

  const entries = fs.readdirSync(env.authFolder, { withFileTypes: true });

  const sessionIds = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  if (sessionIds.length === 0) {
    logger.info("Tidak ada sesi tersimpan untuk dipulihkan");
    return;
  }

  for (const sessionId of sessionIds) {
    /**
     * Sesi yang belum pernah di-scan tidak dipulihkan: pairing dimulai saat
     * pengguna membuka dialog QR, bukan membuat QR di latar belakang.
     */
    if (!isSessionPaired(sessionId)) {
      continue;
    }

    logger.info({ sessionId }, "Memulihkan sesi tersimpan");

    try {
      await startSession(sessionId);
    } catch (error) {
      logger.error({ err: error?.message, sessionId }, "Gagal memulihkan sesi");
    }
  }
};

/** Unduhan media penuh yang sedang berjalan, agar klik ganda tidak mengunduh dua kali. */
const mediaDownloadsInFlight = new Map();

/**
 * Mengunduh media penuh untuk pesan yang sebelumnya hanya disimpan preview-nya,
 * mengunggahnya ke storage, lalu memperbarui pesan. Mengembalikan media publik.
 */
export const downloadDeferredMedia = async (sessionId, whatsappId) => {
  const inflightKey = `${sessionId}:${whatsappId}`;

  if (mediaDownloadsInFlight.has(inflightKey)) {
    return mediaDownloadsInFlight.get(inflightKey);
  }

  const task = (async () => {
    const stored = await findStoredMessage(sessionId, whatsappId);

    if (!stored) {
      const notFound = new Error("Pesan tidak ditemukan");
      notFound.statusCode = 404;
      throw notFound;
    }

    const media = stored.media;

    if (!media?.deferred || !media._source) {
      return toPublicMedia(media);
    }

    const session = sessions.get(sessionId);

    if (!session?.socket || session.status !== "open") {
      const notReady = new Error("Sesi WhatsApp tidak terhubung");
      notReady.statusCode = 409;
      throw notReady;
    }

    const source = media._source;
    const fromBase64 = (value) => (value ? Buffer.from(value, "base64") : undefined);
    const waMessage = {
      key: {
        id: whatsappId,
        remoteJid: source.remoteJid,
        fromMe: source.fromMe,
        ...(source.participant ? { participant: source.participant } : {}),
      },
      message: {
        [source.contentKey]: {
          url: source.url || undefined,
          directPath: source.directPath || undefined,
          mediaKey: fromBase64(source.mediaKey),
          fileEncSha256: fromBase64(source.fileEncSha256),
          fileSha256: fromBase64(source.fileSha256),
          mimetype: media.mimetype,
          fileLength: media.fileLength,
        },
      },
    };

    const buffer = await downloadMediaMessage(
      waMessage,
      "buffer",
      {},
      { logger, reuploadRequest: session.socket.updateMediaMessage },
    );

    if (buffer.length > env.mediaMaxBytes) {
      const tooLarge = new Error("Ukuran media melebihi batas");
      tooLarge.statusCode = 413;
      throw tooLarge;
    }

    const uploadedMedia = await uploadInboundMedia(buffer, {
      mimetype: media.mimetype,
      fileName: media.fileName,
      messageType: stored.messageType,
      sessionId,
    });

    if (!uploadedMedia) {
      const uploadFailed = new Error("Gagal menyimpan media ke storage");
      uploadFailed.statusCode = 502;
      throw uploadFailed;
    }

    const fullMedia = {
      ...uploadedMedia,
      previewUrl: media.previewUrl || null,
      width: media.width ?? null,
      height: media.height ?? null,
      ...(media.isVideoNote ? { isVideoNote: true } : {}),
    };

    await updateStoredMessageMedia(sessionId, whatsappId, fullMedia);

    logger.info(
      { sessionId, whatsappId, bytes: buffer.length },
      "Media penuh diunduh atas permintaan pengguna",
    );

    return fullMedia;
  })();

  mediaDownloadsInFlight.set(inflightKey, task);

  try {
    return await task;
  } finally {
    mediaDownloadsInFlight.delete(inflightKey);
  }
};
