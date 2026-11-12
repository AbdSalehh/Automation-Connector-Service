import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { prisma } from "../lib/prisma.js";
import { extractNumberFromJid } from "../lib/phoneNumber.js";
import { getExcludedJidSet } from "./excludedChat.store.js";
import { extractCloudName, getActiveCloudName } from "./media.service.js";
import { normalizeCallForDisplay } from "../lib/callState.js";
import { toPublicMedia } from "../lib/publicMedia.js";

/**
 * Menandai media yang diunggah ke akun Cloudinary LAIN dari yang aktif
 * sekarang. Setelah kredensial Cloudinary diganti (mis. karena kuota penuh),
 * URL lama tetap tersimpan di database tapi berkasnya tidak lagi dapat diakses.
 * Dengan flag `isStale`, frontend bisa menampilkan placeholder "media tidak
 * tersedia" alih-alih gambar rusak atau tautan mati.
 *
 * Nama cloud dibaca dari field `cloudName` bila ada, atau diurai dari URL agar
 * baris lama (yang belum menyimpan field itu) tetap ikut terdeteksi.
 */
const decorateMedia = (rawMedia) => {
  const media = toPublicMedia(rawMedia);

  if (!media || typeof media !== "object" || !media.url) {
    return media ?? null;
  }

  const activeCloudName = getActiveCloudName();
  const mediaCloudName = media.cloudName || extractCloudName(media.url);

  if (!activeCloudName || !mediaCloudName) {
    return media;
  }

  return { ...media, isStale: mediaCloudName !== activeCloudName };
};

/**
 * Versi `decorateMedia` untuk ringkasan `lastMessage` yang disimpan sebagai
 * JSON pada baris conversation.
 */
const decorateLastMessage = (lastMessage) => {
  if (!lastMessage || typeof lastMessage !== "object") {
    return lastMessage ?? null;
  }

  return { ...lastMessage, media: decorateMedia(lastMessage.media) };
};

const toDate = (value) => {
  const date = value ? new Date(value) : new Date();
  return Number.isNaN(date.getTime()) ? new Date() : date;
};

const normalizeMessage = (jid, message) => ({
  id: message.id,
  jid,
  sender: message.sender || null,
  message: message.message || "",
  name: message.name || "",
  conversationName: message.conversationName?.trim() || "",
  messageType: message.messageType || "text",
  media: message.media || null,
  replyTo: message.replyTo || null,
  mentions: message.mentions || null,
  call: message.call || null,
  fromMe: Boolean(message.fromMe),
  sentAt: toDate(message.sentAt || message.receivedAt),
  receivedAt: message.receivedAt ? toDate(message.receivedAt) : null,
});

const toLastMessage = (message) => ({
  ...message,
  sentAt: message.sentAt.toISOString(),
  receivedAt: message.receivedAt?.toISOString() || null,
});

const serializeMessage = (message) => ({
  id: message.whatsappId,
  jid: message.jid,
  sender: message.sender,
  message: message.message,
  name: message.name,
  messageType: message.messageType,
  media: decorateMedia(message.media),
  replyTo: message.replyTo,
  mentions: message.mentions,
  call: normalizeCallForDisplay(message.call, message.sentAt),
  fromMe: message.fromMe,
  sentAt: message.sentAt.toISOString(),
  receivedAt: message.receivedAt?.toISOString() || null,
});

const enforceConversationLimit = async (conversationId) => {
  const overflowMessages = await prisma.whatsappMessage.findMany({
    where: { conversationId },
    orderBy: [{ sentAt: "desc" }, { id: "desc" }],
    skip: env.chatCacheMaxMessages,
    select: { id: true },
  });

  if (overflowMessages.length > 0) {
    await prisma.whatsappMessage.deleteMany({
      where: {
        id: {
          in: overflowMessages.map((storedMessage) => storedMessage.id),
        },
      },
    });
  }
};

const enforceSessionLimits = async (sessionId) => {
  const overflowConversations = await prisma.whatsappConversation.findMany({
    where: { sessionId },
    orderBy: [{ lastSentAt: "desc" }, { id: "desc" }],
    skip: env.chatCacheMaxConversations,
    select: { id: true },
  });

  if (overflowConversations.length > 0) {
    await prisma.whatsappConversation.deleteMany({
      where: {
        id: {
          in: overflowConversations.map((conversation) => conversation.id),
        },
      },
    });
  }
};

const ensureConversation = async (sessionId, jid, normalizedMessage) => {
  try {
    return await prisma.whatsappConversation.upsert({
      where: { sessionId_jid: { sessionId, jid } },
      create: {
        sessionId,
        jid,
        name: normalizedMessage.conversationName,
        lastMessage: toLastMessage(normalizedMessage),
        lastSentAt: normalizedMessage.sentAt,
      },
      update: normalizedMessage.conversationName
        ? { name: normalizedMessage.conversationName }
        : {},
    });
  } catch (error) {
    if (error?.code !== "P2002") {
      throw error;
    }

    const conversation = await prisma.whatsappConversation.findUnique({
      where: { sessionId_jid: { sessionId, jid } },
    });

    if (!conversation) {
      throw error;
    }

    return conversation;
  }
};

export const addChatMessage = async (
  sessionId,
  jid,
  message,
  { deferRetention = false } = {},
) => {
  if (!sessionId || !jid || !message?.id) {
    return false;
  }

  const normalizedMessage = normalizeMessage(jid, message);

  try {
    const conversation = await ensureConversation(
      sessionId,
      jid,
      normalizedMessage,
    );

    await prisma.whatsappMessage.upsert({
      where: {
        sessionId_whatsappId: {
          sessionId,
          whatsappId: normalizedMessage.id,
        },
      },
      create: {
        whatsappId: normalizedMessage.id,
        conversationId: conversation.id,
        sessionId,
        jid,
        sender: normalizedMessage.sender,
        message: normalizedMessage.message,
        name: normalizedMessage.name,
        messageType: normalizedMessage.messageType,
        media: normalizedMessage.media,
        replyTo: normalizedMessage.replyTo,
        mentions: normalizedMessage.mentions,
        call: normalizedMessage.call,
        fromMe: normalizedMessage.fromMe,
        sentAt: normalizedMessage.sentAt,
        receivedAt: normalizedMessage.receivedAt,
      },
      update: {
        message: normalizedMessage.message,
        messageType: normalizedMessage.messageType,
        mentions: normalizedMessage.mentions,
        call: normalizedMessage.call,
        sentAt: normalizedMessage.sentAt,
        /**
         * Arah panggilan baru diketahui pasti ketika riwayat app-state tiba,
         * setelah barisnya mungkin sudah dibuat dari event `call` langsung.
         */
        fromMe: normalizedMessage.fromMe,
        ...(normalizedMessage.sender
          ? { sender: normalizedMessage.sender }
          : {}),
        /**
         * Media hanya ditimpa bila pemanggil benar-benar membawa media baru.
         * Pesan yang sudah tersimpan dikirim ulang tanpa media (`undefined`)
         * agar tidak diunduh dua kali, sehingga menulis `null` begitu saja
         * akan menghapus berkas yang sudah tersimpan.
         */
        ...(normalizedMessage.media ? { media: normalizedMessage.media } : {}),
      },
    });

    await prisma.whatsappConversation.updateMany({
      where: {
        id: conversation.id,
        lastSentAt: { lte: normalizedMessage.sentAt },
      },
      data: {
        ...(normalizedMessage.conversationName
          ? { name: normalizedMessage.conversationName }
          : {}),
        lastMessage: toLastMessage(normalizedMessage),
        lastSentAt: normalizedMessage.sentAt,
      },
    });

    if (!deferRetention) {
      await enforceConversationLimit(conversation.id);
      await enforceSessionLimits(sessionId);
    }

    return true;
  } catch (error) {
    logger.error(
      { err: error?.message, sessionId, jid },
      "Gagal menyimpan chat WhatsApp ke Supabase",
    );

    return false;
  }
};

export const finalizeHistoryBatch = async (sessionId, conversationJids) => {
  const conversations = await prisma.whatsappConversation.findMany({
    where: {
      sessionId,
      jid: { in: Array.from(new Set(conversationJids)) },
    },
    select: { id: true },
  });

  for (const conversation of conversations) {
    await enforceConversationLimit(conversation.id);
  }

  await enforceSessionLimits(sessionId);
};

/**
 * Membuat atau memperbarui conversation dari daftar chat Baileys. Nama diisi
 * bila tersedia, dan `lastSentAt` hanya dimajukan bila timestamp chat lebih
 * baru agar urutan daftar tetap benar.
 */
export const seedConversation = async (
  sessionId,
  { jid, name, lastSentAt, lastMessage },
) => {
  if (!sessionId || !jid) {
    return;
  }

  const conversationSentAt = toDate(lastSentAt);
  const trimmedName = name?.trim() || "";

  const existing = await prisma.whatsappConversation.findUnique({
    where: { sessionId_jid: { sessionId, jid } },
    select: { lastSentAt: true },
  });

  const shouldAdvanceTimestamp =
    !existing || conversationSentAt > existing.lastSentAt;

  await prisma.whatsappConversation.upsert({
    where: { sessionId_jid: { sessionId, jid } },
    create: {
      sessionId,
      jid,
      name: trimmedName,
      lastMessage: lastMessage || null,
      lastSentAt: conversationSentAt,
    },
    update: {
      ...(trimmedName ? { name: trimmedName } : {}),
      ...(shouldAdvanceTimestamp ? { lastSentAt: conversationSentAt } : {}),
      ...(shouldAdvanceTimestamp && lastMessage ? { lastMessage } : {}),
    },
  });
};

export const updateConversationName = async (sessionId, jid, name) => {
  if (!sessionId || !jid || !name?.trim()) {
    return;
  }

  await prisma.whatsappConversation.updateMany({
    where: { sessionId, jid },
    data: { name: name.trim() },
  });
};

/** Jumlah upsert kontak per transaksi saat sinkronisasi buku kontak. */
const CONTACT_UPSERT_BATCH_SIZE = 100;

/**
 * Menyimpan nama kontak. Entri bertanda `isFallbackName` berasal dari username
 * WhatsApp (`notify`), bukan dari buku kontak perangkat utama, sehingga hanya
 * dipakai saat kontak belum punya nama tersimpan. Tanpa penjaga ini satu event
 * `contacts.update` yang hanya membawa username bisa menimpa nama kontak asli.
 */
export const upsertContactNames = async (sessionId, contacts) => {
  const validContacts = contacts.filter(
    (contact) => contact.jid && contact.name?.trim(),
  );

  /**
   * Sinkronisasi awal membawa seluruh buku kontak (ratusan hingga ribuan
   * entri, dikali tiap varian JID). Menembakkan semuanya sekaligus lewat
   * `Promise.all` menghabiskan pool koneksi dan membuat query lain gagal
   * (P2024). Upsert dikelompokkan dalam transaksi berukuran tetap dan
   * dijalankan berurutan, sehingga hanya memakai satu koneksi dalam satu waktu.
   */
  for (
    let batchStart = 0;
    batchStart < validContacts.length;
    batchStart += CONTACT_UPSERT_BATCH_SIZE
  ) {
    const contactBatch = validContacts.slice(
      batchStart,
      batchStart + CONTACT_UPSERT_BATCH_SIZE,
    );

    await prisma.$transaction(
      contactBatch.map((contact) =>
        prisma.whatsappContact.upsert({
          where: {
            sessionId_jid: { sessionId, jid: contact.jid },
          },
          create: {
            sessionId,
            jid: contact.jid,
            name: contact.name.trim(),
          },
          update: contact.isFallbackName ? {} : { name: contact.name.trim() },
        }),
      ),
    );
  }
};

export const getContactNames = async (sessionId, jids) => {
  const uniqueJids = Array.from(new Set(jids.filter(Boolean)));

  if (uniqueJids.length === 0) {
    return new Map();
  }

  const contacts = await prisma.whatsappContact.findMany({
    where: { sessionId, jid: { in: uniqueJids } },
    select: { jid: true, name: true },
  });

  return new Map(contacts.map((contact) => [contact.jid, contact.name]));
};

/**
 * Menyelesaikan nama tampilan kontak dari buku kontak perangkat utama.
 *
 * Satu-satunya sumber nama kontak untuk seluruh fitur (percakapan, story, chat
 * tersembunyi, panggilan), agar nama yang sama selalu tampil di mana pun.
 * Sebelumnya tiap fitur punya urutan pencarian sendiri sehingga story kadang
 * menampilkan username sementara percakapan menampilkan nama kontak.
 *
 * WhatsApp memakai `@lid` maupun nomor telepon untuk orang yang sama, dan nama
 * pada varian `@lid` sering berupa username (`notify`) dari sinkronisasi lama.
 * Karena itu tiap JID dipetakan dulu ke nomor teleponnya — varian yang juga
 * dipakai daftar percakapan — dan nama di bawah nomor telepon diutamakan.
 *
 * Mengembalikan Map `jid -> nama`; JID tanpa nama mendapat string kosong.
 * JID grup diabaikan karena namanya tidak berasal dari buku kontak.
 */
export const resolveContactNames = async (sessionId, jids) => {
  const uniqueJids = Array.from(
    new Set(jids.filter((jid) => jid && !jid.endsWith("@g.us"))),
  );

  if (!sessionId || uniqueJids.length === 0) {
    return new Map();
  }

  const aliases = await prisma.whatsappJidAlias.findMany({
    where: {
      sessionId,
      OR: [
        { aliasJid: { in: uniqueJids } },
        { canonicalJid: { in: uniqueJids } },
      ],
    },
    select: { aliasJid: true, canonicalJid: true, name: true },
  });

  const canonicalJidByLid = new Map(
    aliases.map((alias) => [alias.aliasJid, alias.canonicalJid]),
  );

  const lidJidsByCanonical = new Map();
  const aliasNameByJid = new Map();

  for (const alias of aliases) {
    lidJidsByCanonical.set(alias.canonicalJid, [
      ...(lidJidsByCanonical.get(alias.canonicalJid) ?? []),
      alias.aliasJid,
    ]);

    if (alias.name?.trim()) {
      aliasNameByJid.set(alias.aliasJid, alias.name.trim());
      aliasNameByJid.set(alias.canonicalJid, alias.name.trim());
    }
  }

  /** Nomor telepon lebih dulu, lalu seluruh varian LID milik orang yang sama. */
  const lookupOrderByJid = new Map(
    uniqueJids.map((jid) => {
      const phoneJid = jid.endsWith("@lid") ? canonicalJidByLid.get(jid) : jid;
      const lidJids = phoneJid ? (lidJidsByCanonical.get(phoneJid) ?? []) : [];

      return [
        jid,
        Array.from(new Set([phoneJid, jid, ...lidJids].filter(Boolean))),
      ];
    }),
  );

  const contactNames = await getContactNames(
    sessionId,
    [...lookupOrderByJid.values()].flat(),
  );

  return new Map(
    uniqueJids.map((jid) => {
      const contactName = lookupOrderByJid
        .get(jid)
        .map((lookupJid) => contactNames.get(lookupJid))
        .find(Boolean);

      return [jid, contactName || aliasNameByJid.get(jid) || ""];
    }),
  );
};

/**
 * Nama cadangan saat kontak tidak ditemukan di buku kontak. JID `@lid` adalah
 * identitas internal WhatsApp sehingga tidak pernah ditampilkan sebagai angka.
 */
export const resolveFallbackDisplayName = (jid) => {
  if (jid.endsWith("@g.us")) {
    return "Grup WhatsApp";
  }

  if (jid.endsWith("@lid")) {
    return "Kontak WhatsApp";
  }

  return extractNumberFromJid(jid) || "Kontak WhatsApp";
};

export const resolveStoredCanonicalJid = async (sessionId, jid) => {
  if (!jid?.endsWith("@lid")) {
    return jid;
  }

  const alias = await prisma.whatsappJidAlias.findUnique({
    where: { sessionId_aliasJid: { sessionId, aliasJid: jid } },
  });

  return alias?.canonicalJid || jid;
};

/**
 * Menghapus alias untuk JID tertentu, mis. identitas akun sendiri yang
 * keliru terpetakan ke nomor orang lain.
 */
export const removeJidAliases = async (sessionId, aliasJids) => {
  if (!sessionId || !aliasJids?.length) {
    return 0;
  }

  const { count } = await prisma.whatsappJidAlias.deleteMany({
    where: { sessionId, aliasJid: { in: aliasJids } },
  });

  return count;
};

export const registerJidAlias = async (
  sessionId,
  aliasJid,
  canonicalJid,
  name = "",
) => {
  if (
    !sessionId ||
    !aliasJid?.endsWith("@lid") ||
    !canonicalJid?.endsWith("@s.whatsapp.net")
  ) {
    return;
  }

  await prisma.whatsappJidAlias.upsert({
    where: { sessionId_aliasJid: { sessionId, aliasJid } },
    create: { sessionId, aliasJid, canonicalJid, name: name.trim() },
    update: { canonicalJid, ...(name.trim() ? { name: name.trim() } : {}) },
  });

  /**
   * Penggabungan percakapan hanya perlu bila ada percakapan di bawah JID LID.
   * Pengecekan murah ini dilakukan di luar transaksi, karena fungsi ini
   * dipanggil untuk setiap kontak saat sinkronisasi dan transaksi interaktif
   * menahan satu koneksi selama beberapa kali bolak-balik ke database.
   */
  const hasLidConversation = await prisma.whatsappConversation.findUnique({
    where: { sessionId_jid: { sessionId, jid: aliasJid } },
    select: { id: true },
  });

  if (!hasLidConversation) {
    return;
  }

  await prisma.$transaction(async (transaction) => {
    const sourceConversation =
      await transaction.whatsappConversation.findUnique({
        where: { sessionId_jid: { sessionId, jid: aliasJid } },
      });

    if (!sourceConversation) {
      return;
    }

    const targetConversation = await transaction.whatsappConversation.upsert({
      where: { sessionId_jid: { sessionId, jid: canonicalJid } },
      create: {
        sessionId,
        jid: canonicalJid,
        name: name.trim() || sourceConversation.name,
        lastMessage: sourceConversation.lastMessage,
        lastSentAt: sourceConversation.lastSentAt,
      },
      update: name.trim() ? { name: name.trim() } : {},
    });

    await transaction.whatsappMessage.updateMany({
      where: { conversationId: sourceConversation.id },
      data: { conversationId: targetConversation.id, jid: canonicalJid },
    });

    const latestMessage = await transaction.whatsappMessage.findFirst({
      where: { conversationId: targetConversation.id },
      orderBy: [{ sentAt: "desc" }, { id: "desc" }],
    });

    if (latestMessage) {
      await transaction.whatsappConversation.update({
        where: { id: targetConversation.id },
        data: {
          lastMessage: serializeMessage(latestMessage),
          lastSentAt: latestMessage.sentAt,
        },
      });
    }

    await transaction.whatsappConversation.delete({
      where: { id: sourceConversation.id },
    });
  });
};

export const listConversations = async (sessionId, { limit, offset }) => {
  const activeSince = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const excludedJidSet = await getExcludedJidSet(sessionId);

  const where = {
    sessionId,
    lastSentAt: { gte: activeSince },
    ...(excludedJidSet.size > 0
      ? { jid: { notIn: Array.from(excludedJidSet) } }
      : {}),
  };

  const [conversations, totalItems] = await prisma.$transaction([
    prisma.whatsappConversation.findMany({
      where,
      orderBy: { lastSentAt: "desc" },
      take: limit,
      skip: offset,
    }),
    prisma.whatsappConversation.count({ where }),
  ]);

  const contactNames = await resolveContactNames(
    sessionId,
    conversations.map((conversation) => conversation.jid),
  );

  return {
    data: conversations.map((conversation) => {
      if (conversation.jid.endsWith("@g.us")) {
        return {
          jid: conversation.jid,
          name: conversation.name?.trim() || "Grup WhatsApp",
          lastMessage: decorateLastMessage(conversation.lastMessage),
        };
      }

      const contactName =
        contactNames.get(conversation.jid) ||
        conversation.name?.trim() ||
        resolveFallbackDisplayName(conversation.jid);

      return {
        jid: conversation.jid,
        name: contactName,
        lastMessage: decorateLastMessage(conversation.lastMessage),
      };
    }),
    metadata: {
      limit,
      offset,
      activeHours: 24,
      totalItems,
      hasMore: offset + conversations.length < totalItems,
    },
  };
};

export const listConversationMessages = async (
  sessionId,
  jid,
  { limit, offset },
) => {
  const activeSince = new Date(Date.now() - 48 * 60 * 60 * 1000);
  const where = { sessionId, jid, sentAt: { gte: activeSince } };
  const [messages, totalItems] = await prisma.$transaction([
    prisma.whatsappMessage.findMany({
      where,
      orderBy: [{ sentAt: "desc" }, { id: "desc" }],
      take: limit,
      skip: offset,
    }),
    prisma.whatsappMessage.count({ where }),
  ]);

  return {
    data: messages.map(serializeMessage),
    metadata: {
      limit,
      offset,
      activeHours: 48,
      totalItems,
      hasMore: offset + messages.length < totalItems,
      nextOffset: offset + messages.length,
    },
  };
};

/**
 * Mengambil baris pesan panggilan yang sudah tersimpan untuk sebuah `callId`,
 * lengkap dengan isi `call`-nya. Dipakai agar event yang datang belakangan
 * tidak menimpa data akhir yang lebih akurat dari riwayat app-state.
 */
export const findStoredCall = async (sessionId, callId) => {
  if (!sessionId || !callId) {
    return null;
  }

  const storedMessage = await prisma.whatsappMessage.findFirst({
    where: {
      sessionId,
      messageType: "call",
      whatsappId: { startsWith: `call:${callId}:` },
    },
    select: { whatsappId: true, call: true },
  });

  return storedMessage
    ? { whatsappId: storedMessage.whatsappId, call: storedMessage.call }
    : null;
};

/**
 * Mencari id pesan panggilan yang sudah tersimpan untuk sebuah `callId`.
 *
 * Satu panggilan dapat terlihat dari dua jalur: event `call` secara langsung
 * dan mutasi app-state `callLogAction` yang menyusul. Keduanya memakai
 * `callId` yang sama namun stempel waktu berbeda, sehingga pencocokan lewat
 * awalan `call:<callId>:` mencegah satu panggilan tercatat dua kali.
 */
export const findCallMessageId = async (sessionId, callId) => {
  if (!sessionId || !callId) {
    return null;
  }

  const existingMessage = await prisma.whatsappMessage.findFirst({
    where: {
      sessionId,
      messageType: "call",
      whatsappId: { startsWith: `call:${callId}:` },
    },
    select: { whatsappId: true },
  });

  return existingMessage?.whatsappId ?? null;
};

/**
 * True bila pesan tersimpan masih berupa placeholder sekali lihat, sehingga
 * isi asli yang dikirim ulang ponsel boleh diunduh dan menggantikannya.
 */
export const isViewOncePlaceholderStored = async (sessionId, whatsappId) => {
  if (!sessionId || !whatsappId) {
    return false;
  }

  const storedMessage = await prisma.whatsappMessage.findUnique({
    where: { sessionId_whatsappId: { sessionId, whatsappId } },
    select: { messageType: true },
  });

  return storedMessage?.messageType === "view_once";
};

export const messageExists = async (sessionId, whatsappId) => {
  if (!sessionId || !whatsappId) {
    return false;
  }

  const existingMessage = await prisma.whatsappMessage.findUnique({
    where: { sessionId_whatsappId: { sessionId, whatsappId } },
    select: { id: true },
  });

  return Boolean(existingMessage);
};

export const clearConversationCache = async (sessionId, jid) => {
  const result = await prisma.whatsappConversation.deleteMany({
    where: { sessionId, jid },
  });

  return result.count > 0;
};

export const clearSessionChatCache = async (sessionId) => {
  const result = await prisma.whatsappConversation.deleteMany({
    where: { sessionId },
  });

  return result.count > 0;
};

/** Membaca satu pesan tersimpan beserta media mentahnya (termasuk `_source`). */
export const findStoredMessage = async (sessionId, whatsappId) => {
  if (!sessionId || !whatsappId) {
    return null;
  }

  return prisma.whatsappMessage.findUnique({
    where: { sessionId_whatsappId: { sessionId, whatsappId } },
    select: {
      whatsappId: true,
      jid: true,
      messageType: true,
      media: true,
      fromMe: true,
    },
  });
};

/** Mengganti media satu pesan (mis. setelah media penuh diunduh). */
export const updateStoredMessageMedia = async (sessionId, whatsappId, media) => {
  await prisma.whatsappMessage.update({
    where: { sessionId_whatsappId: { sessionId, whatsappId } },
    data: { media },
  });
};
