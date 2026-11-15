import { academyCatalog } from "./catalog.js";

const messageKeys = [
  "title", "subject", "occurrence", "apply", "schedule", "action", "book",
  "series", "close", "move", "reschedule", "join", "cancel", "edit", "forward",
  "whole", "date", "quantity", "booking", "seriesId", "recurrence", "room",
  "closed",
] as const;

type Labels<T extends readonly string[]> = { readonly [Index in keyof T]: string };

const catalogs = {
  en: [
    "Academy enrollment", "Subject", "Class occurrence", "Apply", "Class schedule",
    "Action", "Enroll in a class", "Enroll in a weekly series", "Close a class",
    "Move a class", "Reschedule an enrollment", "Join the class waitlist",
    "Cancel an enrollment", "Change one occurrence", "Split this and following classes",
    "Edit the whole series", "Start date", "Quantity or duration", "Booking",
    "Series", "Recurrence", "Replacement room", "Class closed",
  ],
  ko: [
    "아카데미 수강 신청", "과목", "수업 회차", "적용", "수업 일정",
    "작업", "수업 신청", "주간 연속 수업 신청", "수업 마감", "수업 이동",
    "수강 일정 변경", "대기 목록 등록", "수강 취소", "한 회차 변경",
    "이후 수업 분리", "전체 연속 수업 변경", "시작일", "인원 또는 수업 시간", "예약",
    "연속 수업", "반복 회차", "변경할 강의실", "수업이 마감되었습니다",
  ],
  ja: [
    "アカデミー受講申込", "科目", "授業回", "適用", "授業日程",
    "操作", "授業を申し込む", "毎週の授業を申し込む", "授業を締め切る", "授業日を移動",
    "受講日を変更", "キャンセル待ちに登録", "受講を取り消す", "この回を変更",
    "この回以降を分割", "シリーズ全体を編集", "開始日", "人数または授業時間",
    "予約", "シリーズ", "繰り返し回", "変更先の教室", "授業を締め切りました",
  ],
  de: [
    "Akademieanmeldung", "Fach", "Unterrichtstermin", "Anwenden", "Stundenplan",
    "Aktion", "Für eine Stunde anmelden", "Für eine wöchentliche Reihe anmelden",
    "Unterrichtstermin schließen", "Unterrichtstermin verschieben", "Anmeldung umbuchen",
    "Auf die Warteliste setzen", "Anmeldung stornieren", "Einzelnen Termin ändern",
    "Diesen und folgende Termine abtrennen", "Ganze Reihe bearbeiten", "Startdatum",
    "Anzahl oder Dauer", "Buchung", "Reihe", "Wiederholung", "Ersatzraum",
    "Unterrichtstermin geschlossen",
  ],
  fr: [
    "Inscription à l’académie", "Matière", "Séance", "Appliquer", "Emploi du temps",
    "Action", "S’inscrire à une séance", "S’inscrire à une série hebdomadaire",
    "Fermer une séance", "Déplacer une séance", "Replanifier une inscription",
    "Rejoindre la liste d’attente", "Annuler une inscription", "Modifier cette séance",
    "Scinder à partir de cette séance", "Modifier toute la série", "Date de début",
    "Quantité ou durée", "Réservation", "Série", "Récurrence", "Salle de remplacement",
    "Séance fermée",
  ],
} as const satisfies Record<string, Labels<typeof messageKeys>>;

type Locale = keyof typeof catalogs;
type Message = typeof messageKeys[number];

export function academyMessages(language: string) {
  const requested = language.split(/[-;]/u)[0]?.toLowerCase();
  const locale = requested && Object.hasOwn(catalogs, requested)
    ? requested as Locale
    : academyCatalog.defaultLocale;
  const labels = Object.fromEntries(messageKeys.map((key, index) => (
    [key, catalogs[locale][index]]
  ))) as Readonly<Record<Message, string>>;
  return { locale, labels };
}
