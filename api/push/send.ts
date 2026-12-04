import {
  dispatchPushToSubscriptions,
  ensureWebPushConfigured,
  jsonResponse,
  listAllPushSubscriptions,
  matchesCaller,
  parseTimestampMs,
  PushLang,
  sanitizePushIconUrl,
  StoredVercelPushSub,
  verifyPushCaller,
} from './_lib.ts';

export async function POST(request: Request): Promise<Response> {
  if (!ensureWebPushConfigured()) {
    return jsonResponse({ error: 'VAPID keys are not configured on this server.' }, 503);
  }

  const caller = await verifyPushCaller(request);
  if (!caller) {
    return jsonResponse({ error: 'Authentication required.' }, 401);
  }

  let body: {
    kind?: unknown;
    title?: unknown;
    preview?: unknown;
    fullBody?: unknown;
    announcementType?: unknown;
    announcementId?: unknown;
    notificationId?: unknown;
    postId?: unknown;
    commentId?: unknown;
    messageId?: unknown;
    studentId?: unknown;
    chapterNumber?: unknown;
    linkTab?: unknown;
    category?: unknown;
    createdAtMs?: unknown;
    recipientUid?: unknown;
    recipientUserId?: unknown;
    recipientEmail?: unknown;
    recipientUids?: unknown;
    recipientUserIds?: unknown;
    recipientEmails?: unknown;
    senderName?: unknown;
    senderUserId?: unknown;
    senderIcon?: unknown;
    groupId?: unknown;
    groupName?: unknown;
    fcmToken?: unknown;
  };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  const kind = String(body.kind || '').trim();
  const title = String(body.title || '').trim().slice(0, 120);
  const preview = String(body.preview || '').trim().slice(0, 220);
  const fullBody = String(body.fullBody || body.preview || '').trim().slice(0, 1200);
  const senderIcon = sanitizePushIconUrl(typeof body.senderIcon === 'string' ? body.senderIcon : '');
  const createdAtMs = parseTimestampMs(body.createdAtMs) || Date.now();
  const notificationId =
    typeof body.notificationId === 'number' && Number.isFinite(body.notificationId)
      ? body.notificationId
      : null;

  const allSubs = await listAllPushSubscriptions();
  const callerHasTeacherSub = allSubs.some(
    (s) => matchesCaller(s, caller) && s.role === 'teacher'
  );
  const callerIsPrivileged =
    caller.isAdmin || caller.role === 'teacher' || callerHasTeacherSub;

  if (kind === 'announcement' || kind === 'chapter' || kind === 'question' || kind === 'material') {
    if (!callerIsPrivileged) {
      return jsonResponse({ error: 'Only teachers/admins can broadcast curriculum/announcement pushes.' }, 403);
    }
    if (!title && !preview) {
      return jsonResponse({ error: 'Title or preview is required.' }, 400);
    }

    const annType =
      kind === 'material' || body.announcementType === 'material'
        ? 'material'
        : kind === 'chapter' || kind === 'question'
        ? kind
        : 'announcement';
    const annId =
      typeof body.announcementId === 'number' && Number.isFinite(body.announcementId)
        ? body.announcementId
        : null;
    const chapterNum =
      typeof body.chapterNumber === 'number' && Number.isInteger(body.chapterNumber)
        ? body.chapterNumber
        : null;
    const targetTab =
      typeof body.linkTab === 'string' && body.linkTab
        ? body.linkTab
        : annType === 'chapter' || annType === 'question'
        ? 'multiple-choice'
        : 'home';
    const url =
      annType === 'announcement' || annType === 'material'
        ? annId
          ? `/?tab=home&announcementId=${annId}`
          : '/?tab=home'
        : `/?tab=${encodeURIComponent(targetTab)}`;
    const tag = annId
      ? `grade9hub-announcement-${annId}`
      : `grade9hub-${annType}-${chapterNum || createdAtMs}`;

    const targets = allSubs.filter((s) => !matchesCaller(s, caller));
    const result = await dispatchPushToSubscriptions(
      targets,
      (lang: PushLang) => ({
        title:
          annType === 'chapter' || annType === 'question'
            ? title || 'Grade 9 Hub'
            : lang === 'ku'
            ? annType === 'material'
              ? `مەلزەمەی نوێ: ${title}`
              : `ڕاگەیاندن: ${title}`
            : lang === 'ar'
            ? annType === 'material'
              ? `مادة دراسية جديدة: ${title}`
              : `إعلان: ${title}`
            : annType === 'material'
            ? `New Study Material: ${title}`
            : `Announcement: ${title}`,
        body: preview || title,
        fullBody: fullBody || preview || title,
        url,
        tab: targetTab,
        tag,
        icon: senderIcon,
        createdAtMs,
        data: {
          category: annType,
          ...(annId ? { announcementId: annId } : {}),
          ...(notificationId ? { notificationId } : {}),
        },
      }),
      { createdAtMs }
    );

    return jsonResponse({ ok: true, targets: targets.length, ...result });
  }

  const senderDisplay =
    String(body.senderName || '').trim().slice(0, 80) || caller.email.split('@')[0] || 'Classmate';
  const senderNumericId =
    typeof body.senderUserId === 'number' && Number.isInteger(body.senderUserId)
      ? body.senderUserId
      : caller.userId;

  if (kind === 'dm') {
    const recipientUid = typeof body.recipientUid === 'string' ? body.recipientUid.trim() : '';
    const recipientEmail =
      typeof body.recipientEmail === 'string' ? body.recipientEmail.trim().toLowerCase() : '';
    const recipientUserId =
      typeof body.recipientUserId === 'number' && Number.isInteger(body.recipientUserId)
        ? body.recipientUserId
        : null;

    if (!recipientUid && !recipientUserId && !recipientEmail) {
      return jsonResponse({ error: 'Target recipient is required.' }, 400);
    }

    const url = senderNumericId
      ? `/?tab=community&communityTab=dm&peerId=${senderNumericId}`
      : '/?tab=community&communityTab=dm';
    const messageId =
      typeof body.messageId === 'number' && Number.isFinite(body.messageId)
        ? body.messageId
        : createdAtMs;
    const tag = `grade9hub-dm-${senderNumericId || caller.firebaseUid || caller.email}-${messageId}`;

    const targets = allSubs.filter((s: StoredVercelPushSub) => {
      if (matchesCaller(s, caller)) return false;
      if (recipientUid && s.firebaseUid === recipientUid) return true;
      if (recipientEmail && s.email && s.email.toLowerCase() === recipientEmail) return true;
      if (recipientUserId && s.userId === recipientUserId) return true;
      return false;
    });

    const result = await dispatchPushToSubscriptions(
      targets,
      (lang: PushLang) => ({
        title:
          lang === 'ku'
            ? `نامەیەکی نوێ لە ${senderDisplay}`
            : lang === 'ar'
            ? `رسالة جديدة من ${senderDisplay}`
            : `New message from ${senderDisplay}`,
        body: preview || 'Sent a message',
        fullBody: fullBody || preview || 'Sent a message',
        url,
        tab: 'community',
        tag,
        icon: senderIcon,
        createdAtMs,
        data: {
          category: 'reply',
          communityTab: 'dm',
          ...(senderNumericId ? { peerId: senderNumericId } : {}),
          ...(notificationId ? { notificationId } : {}),
        },
      }),
      { createdAtMs }
    );

    return jsonResponse({ ok: true, targets: targets.length, ...result });
  }

  if (kind === 'community_post') {
    const postId =
      typeof body.postId === 'number' && Number.isFinite(body.postId) ? body.postId : createdAtMs;
    const chapterNum =
      typeof body.chapterNumber === 'number' && Number.isInteger(body.chapterNumber)
        ? body.chapterNumber
        : null;
    const url = `/?tab=community&communityTab=feed&postId=${postId}`;
    const tag = `grade9hub-post-${postId}`;
    const targets = allSubs.filter((s) => !matchesCaller(s, caller));

    const result = await dispatchPushToSubscriptions(
      targets,
      (lang: PushLang) => ({
        title:
          lang === 'ku'
            ? chapterNum
              ? `${senderDisplay} · بەشی ${chapterNum}`
              : `پۆستێکی نوێ لە ${senderDisplay}`
            : lang === 'ar'
            ? chapterNum
              ? `${senderDisplay} · الفصل ${chapterNum}`
              : `منشور جديد من ${senderDisplay}`
            : chapterNum
            ? `${senderDisplay} · Chapter ${chapterNum}`
            : `New post from ${senderDisplay}`,
        body: preview || 'Shared a new study post in Community.',
        fullBody: fullBody || preview || 'Shared a new study post in Community.',
        url,
        tab: 'community',
        tag,
        icon: senderIcon,
        createdAtMs,
        data: {
          category: 'announcement',
          communityTab: 'feed',
          postId,
        },
      }),
      { createdAtMs }
    );

    return jsonResponse({ ok: true, targets: targets.length, ...result });
  }

  if (kind === 'community_comment') {
    const postId =
      typeof body.postId === 'number' && Number.isFinite(body.postId) ? body.postId : createdAtMs;
    const commentId =
      typeof body.commentId === 'number' && Number.isFinite(body.commentId)
        ? body.commentId
        : createdAtMs;
    const recipientUid = typeof body.recipientUid === 'string' ? body.recipientUid.trim() : '';
    const recipientEmail =
      typeof body.recipientEmail === 'string' ? body.recipientEmail.trim().toLowerCase() : '';
    const recipientUserId =
      typeof body.recipientUserId === 'number' && Number.isInteger(body.recipientUserId)
        ? body.recipientUserId
        : null;

    if (!recipientUid && !recipientUserId && !recipientEmail) {
      return jsonResponse({ error: 'Post author recipient is required.' }, 400);
    }

    const url = `/?tab=community&communityTab=feed&postId=${postId}`;
    const tag = `grade9hub-comment-${postId}-${commentId}`;
    const targets = allSubs.filter((s: StoredVercelPushSub) => {
      if (matchesCaller(s, caller)) return false;
      if (recipientUid && s.firebaseUid === recipientUid) return true;
      if (recipientEmail && s.email && s.email.toLowerCase() === recipientEmail) return true;
      if (recipientUserId && s.userId === recipientUserId) return true;
      return false;
    });

    const result = await dispatchPushToSubscriptions(
      targets,
      (lang: PushLang) => ({
        title:
          lang === 'ku'
            ? `${senderDisplay} لێدوانی لەسەر پۆستەکەت نووسی`
            : lang === 'ar'
            ? `علّق ${senderDisplay} على منشورك`
            : `${senderDisplay} commented on your post`,
        body: preview || 'Replied to your post',
        fullBody: fullBody || preview || 'Replied to your post',
        url,
        tab: 'community',
        tag,
        icon: senderIcon,
        createdAtMs,
        data: {
          category: 'reply',
          communityTab: 'feed',
          postId,
        },
      }),
      { createdAtMs }
    );

    return jsonResponse({ ok: true, targets: targets.length, ...result });
  }

  if (kind === 'group_message') {
    const groupId =
      typeof body.groupId === 'number' && Number.isFinite(body.groupId) ? body.groupId : 0;
    const messageId =
      typeof body.messageId === 'number' && Number.isFinite(body.messageId)
        ? body.messageId
        : createdAtMs;
    const groupName = String(body.groupName || '').trim().slice(0, 80) || 'Study Group';
    const uidSet = new Set(
      Array.isArray(body.recipientUids)
        ? body.recipientUids.map((v) => String(v || '').trim()).filter(Boolean)
        : []
    );
    const emailSet = new Set(
      Array.isArray(body.recipientEmails)
        ? body.recipientEmails.map((v) => String(v || '').trim().toLowerCase()).filter(Boolean)
        : []
    );
    const userIdSet = new Set(
      Array.isArray(body.recipientUserIds)
        ? body.recipientUserIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0)
        : []
    );

    const targets = allSubs.filter((s: StoredVercelPushSub) => {
      if (matchesCaller(s, caller)) return false;
      if (uidSet.size === 0 && emailSet.size === 0 && userIdSet.size === 0) return true;
      if (s.firebaseUid && uidSet.has(s.firebaseUid)) return true;
      if (s.email && emailSet.has(s.email.toLowerCase())) return true;
      if (s.userId && userIdSet.has(s.userId)) return true;
      return false;
    });

    const url = groupId
      ? `/?tab=community&communityTab=groups&groupId=${groupId}`
      : '/?tab=community&communityTab=groups';
    const tag = `grade9hub-group-${groupId || 'chat'}-${messageId}`;

    const result = await dispatchPushToSubscriptions(
      targets,
      () => ({
        title: `${senderDisplay} · ${groupName}`,
        body: preview || 'Sent a group message',
        fullBody: fullBody || preview || 'Sent a group message',
        url,
        tab: 'community',
        tag,
        icon: senderIcon,
        createdAtMs,
        data: {
          category: 'reply',
          communityTab: 'groups',
          ...(groupId ? { groupId } : {}),
        },
      }),
      { createdAtMs }
    );

    return jsonResponse({ ok: true, targets: targets.length, ...result });
  }

  if (kind === 'teacher_message') {
    const studentId =
      typeof body.studentId === 'number' && Number.isInteger(body.studentId)
        ? body.studentId
        : senderNumericId;
    const messageId =
      typeof body.messageId === 'number' && Number.isFinite(body.messageId)
        ? body.messageId
        : createdAtMs;
    const recipientUid = typeof body.recipientUid === 'string' ? body.recipientUid.trim() : '';
    const recipientEmail =
      typeof body.recipientEmail === 'string' ? body.recipientEmail.trim().toLowerCase() : '';
    const recipientUserId =
      typeof body.recipientUserId === 'number' && Number.isInteger(body.recipientUserId)
        ? body.recipientUserId
        : studentId;

    const targets = allSubs.filter((s: StoredVercelPushSub) => {
      if (matchesCaller(s, caller)) return false;
      if (callerIsPrivileged) {
        if (recipientUid && s.firebaseUid === recipientUid) return true;
        if (recipientEmail && s.email && s.email.toLowerCase() === recipientEmail) return true;
        if (recipientUserId && s.userId === recipientUserId) return true;
        return false;
      }
      return s.role === 'teacher';
    });

    const url = studentId ? `/?tab=ask-teacher&studentId=${studentId}` : '/?tab=ask-teacher';
    const tag = `grade9hub-teacher-${studentId || 'chat'}-${messageId}`;

    const result = await dispatchPushToSubscriptions(
      targets,
      (lang: PushLang) => ({
        title: callerIsPrivileged
          ? lang === 'ku'
            ? `وەڵام لە ${senderDisplay}`
            : lang === 'ar'
            ? `رد من ${senderDisplay}`
            : `Reply from ${senderDisplay}`
          : lang === 'ku'
          ? `پرسیار لە ${senderDisplay}`
          : lang === 'ar'
          ? `سؤال من ${senderDisplay}`
          : `Question from ${senderDisplay}`,
        body: preview || 'Sent a message',
        fullBody: fullBody || preview || 'Sent a message',
        url,
        tab: 'ask-teacher',
        tag,
        icon: senderIcon,
        createdAtMs,
        data: {
          category: 'reply',
          ...(studentId ? { studentId } : {}),
        },
      }),
      { createdAtMs }
    );

    return jsonResponse({ ok: true, targets: targets.length, ...result });
  }

  return jsonResponse({ error: 'Unsupported push notification kind.' }, 400);
}
