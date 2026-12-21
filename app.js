"use strict";

const $ = (id) => document.getElementById(id);
const fa = (value) => Number(value || 0).toLocaleString("fa-IR");
const todayISO = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[c]));
const faDate = (date) => {
  if (!date) return "—";
  try { return new Date(`${date}T12:00:00`).toLocaleDateString("fa-IR-u-ca-persian"); }
  catch { return date; }
};
const WEEK = ["شنبه", "یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه"];
const PAGES = {
  home: "نمای کلی", attendance: "حضور و غیاب", schedule: "برنامه هفتگی",
  students: "دانش‌آموزان", measurements: "اندازه‌گیری‌ها", exams: "آزمون‌ها",
  reports: "گزارش‌ها", settings: "تنظیمات و پشتیبان"
};
const blankData = () => ({
  version: 3, schools: [], records: {}, plans: {}, measurements: {},
  exams: {}, notes: {}, settings: { theme: "light", penalty: 0.25 }, updatedAt: ""
});

let state = blankData();
let activePage = "home";
let currentUser = null;
let supabase = null;
let selectedSchoolId = "";
let selectedClassId = "";
let attendanceDate = todayISO();
let attendanceDraft = {};
let attendanceDraftKey = "";
let online = false;
let pendingSync = null;
let realtimeChannel = null;
let lastCloudUpdate = "";
let toastTimer;

function showToast(message) {
  const toast = $("toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2600);
}

function cloudConfigured() {
  const config = window.APP_CONFIG || {};
  return Boolean(config.supabaseUrl && config.supabaseAnonKey && window.supabase?.createClient);
}

function hasSupabaseConfig() {
  const config = window.APP_CONFIG || {};
  return Boolean(config.supabaseUrl && config.supabaseAnonKey);
}

function loadSupabaseSdk() {
  if (window.supabase?.createClient) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("کتابخانه‌ی Supabase بارگیری نشد."));
    document.head.appendChild(script);
  });
}

function storageKey(user = currentUser) {
  return user ? `pe-fitness-user-${user.id}` : "pe-fitness-guest-v3";
}

function migrateData(raw) {
  const base = blankData();
  if (!raw || typeof raw !== "object") return base;
  const result = { ...base, ...raw, settings: { ...base.settings, ...(raw.settings || {}) } };
  result.schools = Array.isArray(raw.schools) ? raw.schools : [];
  result.records = raw.records && typeof raw.records === "object" ? raw.records : {};
  if (!raw.records && raw.recs && typeof raw.recs === "object") {
    Object.entries(raw.recs).forEach(([key, students]) => {
      const attendance = {};
      Object.entries(students || {}).forEach(([studentId, record]) => {
        attendance[studentId] = {
          present: Boolean(record.a), uniform: Boolean(record.u), warmup: Boolean(record.w),
          active: Boolean(record.g), incidents: Array.isArray(record.d) ? record.d.length : 0,
          note: String(record.m || "")
        };
      });
      result.records[key] = { attendance, note: String(raw.notes?.[key] || "") };
    });
  }
  result.plans = raw.plans && typeof raw.plans === "object" ? raw.plans : {};
  if (!raw.plans && raw.plan && typeof raw.plan === "object") {
    Object.entries(raw.plan).forEach(([classId, plans]) => {
      result.plans[classId] = (plans || []).map((item) => ({
        id: item.id || uid(), day: item.d, time: item.t, title: item.x || "جلسه‌ی تربیت بدنی"
      }));
    });
  }
  result.measurements = raw.measurements && typeof raw.measurements === "object" ? raw.measurements : {};
  if (!raw.measurements && raw.hw && typeof raw.hw === "object") {
    Object.entries(raw.hw).forEach(([studentId, entries]) => {
      result.measurements[studentId] = (entries || []).map((entry) => ({
        id: uid(), date: entry.d || "", height: Number(entry.h) || 0, weight: Number(entry.w) || 0
      }));
    });
  }
  result.exams = raw.exams && typeof raw.exams === "object" ? raw.exams : {};
  if (!raw.exams && raw.ex && typeof raw.ex === "object") {
    Object.entries(raw.ex).forEach(([classId, oldExams]) => {
      result.exams[classId] = (oldExams.n || []).map((exam, index) => {
        const scores = {};
        Object.entries(oldExams.s || {}).forEach(([studentId, values]) => {
          const value = values[index];
          if (value !== "" && value != null) scores[studentId] = Number(value);
        });
        return { id: uid(), name: exam.n || `آزمون ${index + 1}`, max: Number(exam.m) || 20, date: exam.d || "", scores };
      });
    });
  }
  result.notes = raw.notes && typeof raw.notes === "object" ? raw.notes : {};
  result.schools = result.schools.map((school) => ({
    id: school.id || uid(),
    name: String(school.name || "مدرسه"),
    classes: (Array.isArray(school.classes) ? school.classes : []).map((klass) => ({
      id: klass.id || uid(),
      name: String(klass.name || "کلاس"),
      students: (Array.isArray(klass.students) ? klass.students : []).map((student) => ({
        id: student.id || uid(),
        name: String(student.name || "دانش‌آموز")
      }))
    }))
  }));
  return result;
}

function safeLocalRead(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? migrateData(JSON.parse(raw)) : null;
  } catch (error) {
    console.error("Could not read saved data", error);
    showToast("خواندن اطلاعات ذخیره‌شده ناموفق بود.");
    return null;
  }
}

function persistLocal() {
  state.updatedAt = new Date().toISOString();
  try {
    localStorage.setItem(storageKey(), JSON.stringify(state));
    setSyncStatus(currentUser ? "saving" : "offline");
  } catch (error) {
    console.error("Could not save local data", error);
    showToast("فضای ذخیره‌سازی دستگاه پر است؛ از اطلاعات پشتیبان بگیرید.");
    return;
  }
  if (currentUser && online) {
    clearTimeout(pendingSync);
    pendingSync = setTimeout(syncToCloud, 750);
  }
}

function setSyncStatus(status, detail) {
  const labels = {
    offline: ["حالت آفلاین", "ذخیره‌ی این دستگاه"],
    saving: ["در حال همگام‌سازی", "ذخیره‌ی تغییرات در ابر"],
    online: ["همگام‌سازی فعال", "اطلاعات در فضای ابری"],
    error: ["همگام‌سازی ناموفق", "اتصال را بررسی کنید"]
  };
  const [label, sub] = labels[status] || labels.offline;
  $("cloudLabel").textContent = label;
  $("cloudDetail").textContent = detail || sub;
  $("cloudDot").classList.toggle("online", status === "online");
  $("syncPill").classList.toggle("online", status === "online");
  $("syncPill").querySelector("span").textContent = status === "online" ? "همگام" : status === "saving" ? "در حال ذخیره" : status === "error" ? "خطای ابر" : "آفلاین";
}

function currentSchool() {
  return state.schools.find((school) => school.id === selectedSchoolId) || null;
}
function currentClass() {
  return currentSchool()?.classes.find((klass) => klass.id === selectedClassId) || null;
}
function fixSelection() {
  if (!currentSchool()) selectedSchoolId = state.schools[0]?.id || "";
  if (!currentClass()) selectedClassId = currentSchool()?.classes[0]?.id || "";
}

function renderSelectors() {
  fixSelection();
  const schoolSelect = $("schoolSelect");
  const classSelect = $("classSelect");
  schoolSelect.innerHTML = state.schools.length
    ? state.schools.map((school) => `<option value="${esc(school.id)}"${school.id === selectedSchoolId ? " selected" : ""}>${esc(school.name)}</option>`).join("")
    : `<option value="">هنوز مدرسه‌ای نیست</option>`;
  const classes = currentSchool()?.classes || [];
  classSelect.innerHTML = classes.length
    ? classes.map((klass) => `<option value="${esc(klass.id)}"${klass.id === selectedClassId ? " selected" : ""}>${esc(klass.name)}</option>`).join("")
    : `<option value="">هنوز کلاسی نیست</option>`;
}

function pageHeading(title, description, actions = "") {
  return `<div class="page-heading"><div><h1>${title}</h1><p>${description}</p></div><div class="heading-actions">${actions}</div></div>`;
}
function emptyState(icon, message) {
  return `<div class="empty-state"><span class="empty-icon">${icon}</span>${message}</div>`;
}
function noClassContent() {
  return `<div class="panel empty-school"><div class="empty-icon">🏫</div><h2>برای شروع، مدرسه‌تان را بسازید</h2><p>مدرسه و کلاس خود را اضافه کنید، سپس فهرست دانش‌آموزان را وارد کنید. اطلاعات به‌صورت خودکار ذخیره می‌شوند.</p><button class="btn primary" data-page="settings">＋ ساخت مدرسه</button></div>`;
}
function render() {
  renderSelectors();
  $("pageBreadcrumb").textContent = PAGES[activePage];
  $("todayLine").textContent = `${WEEK[(new Date().getDay() + 1) % 7]} ${faDate(todayISO())}`;
  document.querySelectorAll(".nav-item").forEach((button) => button.classList.toggle("active", button.dataset.page === activePage));
  if (!state.schools.length && activePage !== "settings") {
    $("pageContent").innerHTML = noClassContent();
    return;
  }
  const renderers = {
    home: renderHome, attendance: renderAttendance, schedule: renderSchedule,
    students: renderStudents, measurements: renderMeasurements, exams: renderExams,
    reports: renderReports, settings: renderSettings
  };
  $("pageContent").innerHTML = renderers[activePage]();
}

function allClasses() {
  return state.schools.flatMap((school) => (school.classes || []).map((klass) => ({ school, klass })));
}
function weekdayIndex(date) {
  return (new Date(`${date}T12:00:00`).getDay() + 1) % 7;
}
function recordKey(classId, date) {
  return `${classId}|${date}`;
}
function scheduledToday() {
  const day = weekdayIndex(todayISO());
  return allClasses().flatMap(({ school, klass }) =>
    (state.plans[klass.id] || [])
      .filter((item) => Number(item.day) === day)
      .map((item) => ({ school, klass, item }))
  ).sort((a, b) => String(a.item.time || "").localeCompare(String(b.item.time || "")));
}

function renderHome() {
  const klass = currentClass();
  const students = klass?.students || [];
  const sessions = Object.keys(state.records).filter((key) => key.startsWith(`${klass?.id || ""}|`));
  const todaySchedule = scheduledToday();
  const schoolCount = state.schools.length;
  const classCount = allClasses().length;
  const studentCount = allClasses().reduce((sum, item) => sum + item.klass.students.length, 0);
  const todayRecord = klass ? state.records[recordKey(klass.id, todayISO())] : null;
  const presentToday = todayRecord ? Object.values(todayRecord.attendance || {}).filter((entry) => entry.present).length : 0;
  return pageHeading("سلام، روزتان پرانرژی! ☀️", "یک نگاه سریع به وضعیت کلاس و برنامه‌ی امروز.", `<button class="btn primary" data-page="attendance">＋ ثبت حضور امروز</button>`) +
    `<div class="stats-grid">
      <article class="stat-card"><div class="stat-top"><span class="stat-label">مدرسه‌ها</span><span class="stat-icon">🏫</span></div><b class="stat-value">${fa(schoolCount)}</b><span class="stat-label">فضای کاری شما</span></article>
      <article class="stat-card"><div class="stat-top"><span class="stat-label">کلاس‌ها</span><span class="stat-icon">▦</span></div><b class="stat-value">${fa(classCount)}</b><span class="stat-label">در همه‌ی مدرسه‌ها</span></article>
      <article class="stat-card"><div class="stat-top"><span class="stat-label">دانش‌آموزان</span><span class="stat-icon">♙</span></div><b class="stat-value">${fa(studentCount)}</b><span class="stat-label">در همه‌ی کلاس‌ها</span></article>
      <article class="stat-card"><div class="stat-top"><span class="stat-label">حاضر امروز</span><span class="stat-icon">✓</span></div><b class="stat-value">${fa(presentToday)}<small class="muted"> / ${fa(students.length)}</small></b><span class="stat-label">${todayRecord ? "ثبت حضور کلاس انتخاب‌شده" : "هنوز جلسه‌ای ثبت نشده"}</span></article>
    </div>
    <div class="dashboard-grid">
      <section class="panel"><div class="panel-heading"><div><h2>برنامه‌ی امروز</h2><p>${faDate(todayISO())}</p></div><button class="btn small" data-page="schedule">مدیریت برنامه</button></div>
        ${todaySchedule.length ? todaySchedule.map(({ school, klass: c, item }) => `<div class="schedule-row"><span class="round-icon">◷</span><div class="row-main"><b>${esc(item.title || "جلسه‌ی تربیت بدنی")}</b><small>${esc(school.name)} · ${esc(c.name)}</small></div><span class="chip">${esc(item.time || "—")}</span><button class="btn small" data-action="go-class" data-school="${esc(school.id)}" data-class="${esc(c.id)}">ثبت حضور</button></div>`).join("") : emptyState("📅", "برای امروز برنامه‌ای وجود ندارد. از بخش برنامه هفتگی، جلسه اضافه کنید.")}
      </section>
      <section class="panel"><div class="panel-heading"><div><h2>کلاس انتخاب‌شده</h2><p>${klass ? esc(currentSchool().name) : "یک کلاس انتخاب کنید"}</p></div><span class="round-icon">🎒</span></div>
        ${klass ? `<div class="class-row"><div class="row-main"><b>${esc(klass.name)}</b><small>${fa(students.length)} دانش‌آموز · ${fa(sessions.length)} جلسه‌ی ثبت‌شده</small><div class="progress-track"><span style="width:${students.length ? Math.round(presentToday / students.length * 100) : 0}%"></span></div></div><span class="row-end">${students.length ? `${fa(Math.round(presentToday / students.length * 100))}٪` : "—"}</span></div><button class="btn subtle full" data-page="students">رفتن به فهرست دانش‌آموزان ←</button>` : emptyState("🏫", "برای مشاهده‌ی خلاصه، ابتدا یک کلاس ایجاد کنید.")}
      </section>
    </div>`;
}

function loadAttendanceDraft() {
  const klass = currentClass();
  if (!klass) { attendanceDraft = {}; attendanceDraftKey = ""; return; }
  const key = recordKey(klass.id, attendanceDate);
  if (attendanceDraftKey === key) return;
  const saved = state.records[key];
  attendanceDraft = {};
  klass.students.forEach((student) => {
    const previous = saved?.attendance?.[student.id];
    attendanceDraft[student.id] = previous ? { ...previous } : { present: true, uniform: true, warmup: true, active: true, incidents: 0, note: "" };
  });
  attendanceDraftKey = key;
}
function attendanceCounts() {
  const entries = Object.values(attendanceDraft);
  return { present: entries.filter((entry) => entry.present).length, total: entries.length };
}
function renderAttendance() {
  const klass = currentClass();
  if (!klass) return noClassContent();
  loadAttendanceDraft();
  const counts = attendanceCounts();
  const record = state.records[recordKey(klass.id, attendanceDate)];
  const cards = klass.students.map((student) => {
    const entry = attendanceDraft[student.id];
    const mark = (field, label, yes, no) => `<button class="check-btn ${entry[field] ? "yes" : field === "present" ? "absent" : ""}" data-action="toggle-attendance" data-student="${esc(student.id)}" data-field="${field}">${entry[field] ? yes : no}</button>`;
    return `<tr><td><span class="attendance-name"><span class="avatar-small">${esc(student.name.trim().charAt(0))}</span><b>${esc(student.name)}</b></span></td>
      <td>${mark("present", "حاضر", "حاضر", "غایب")}</td><td>${mark("uniform", "لباس", "دارد", "ندارد")}</td>
      <td>${mark("warmup", "گرم‌کردن", "انجام شد", "انجام نشد")}</td><td>${mark("active", "فعالیت", "انجام داد", "انجام نداد")}</td>
      <td><button class="check-btn" data-action="incident" data-student="${esc(student.id)}">＋ بی‌نظمی (${fa(entry.incidents || 0)})</button></td>
      <td><input class="note-input" data-action="attendance-note" data-student="${esc(student.id)}" value="${esc(entry.note || "")}" placeholder="یادداشت کوتاه"></td></tr>`;
  }).join("");
  return pageHeading(`حضور و غیاب · ${esc(klass.name)}`, "وضعیت جلسه را ثبت کنید؛ تغییرات به‌صورت خودکار ذخیره می‌شوند.", `<button class="btn" data-action="mark-all">همه حاضر</button>`) +
    `<section class="panel"><div class="toolbar day-nav"><label class="form-field"><span class="sr-only">تاریخ جلسه</span><input type="date" id="attendanceDate" value="${attendanceDate}"></label><span class="chip">${WEEK[weekdayIndex(attendanceDate)]} ${faDate(attendanceDate)}</span><span class="row-end">${fa(counts.present)} حاضر از ${fa(counts.total)}</span><button class="btn small" data-action="attendance-today">امروز</button></div>
      <div class="toolbar"><input id="attendanceSearch" type="search" placeholder="جست‌وجوی دانش‌آموز..." aria-label="جست‌وجوی دانش‌آموز"><button class="btn small" data-action="show-absent">فقط غایبان</button><span class="muted tiny">${record ? "این جلسه قبلاً ثبت شده است." : "پس از پایان ثبت، دکمه‌ی ذخیره را بزنید."}</span></div>
      ${klass.students.length ? `<div class="table-wrap"><table><thead><tr><th>دانش‌آموز</th><th>حضور</th><th>لباس ورزشی</th><th>گرم‌کردن</th><th>فعالیت</th><th>بی‌نظمی</th><th>یادداشت</th></tr></thead><tbody>${cards}</tbody></table></div>` : emptyState("♙", "هنوز دانش‌آموزی به این کلاس اضافه نشده.")}
      <div class="inline-form" style="margin-top:14px"><div class="form-field"><label for="sessionNote">یادداشت کلی جلسه</label><input id="sessionNote" value="${esc(record?.note || "")}" placeholder="موضوع یا توضیح کوتاه جلسه"></div><button class="btn primary" data-action="save-attendance">ذخیره‌ی جلسه</button></div>
    </section>`;
}

function renderSchedule() {
  const klass = currentClass();
  if (!klass) return noClassContent();
  const plans = state.plans[klass.id] || [];
  return pageHeading(`برنامه‌ی هفتگی · ${esc(klass.name)}`, "برنامه‌ی کلاس را تنظیم کنید تا جلسه‌های امروز در نمای کلی نمایش داده شوند.") +
    `<section class="panel"><div class="inline-form">
      <div class="form-field"><label for="planDay">روز هفته</label><select id="planDay">${WEEK.map((day, i) => `<option value="${i}">${day}</option>`).join("")}</select></div>
      <div class="form-field"><label for="planTime">ساعت</label><input id="planTime" type="time" value="10:00"></div>
      <div class="form-field"><label for="planTitle">موضوع جلسه</label><input id="planTitle" placeholder="مثلاً والیبال و گرم‌کردن"></div>
      <button class="btn primary" data-action="add-plan">＋ افزودن برنامه</button>
    </div>
    ${plans.length ? WEEK.map((day, index) => {
      const items = plans.filter((item) => Number(item.day) === index).sort((a, b) => String(a.time).localeCompare(String(b.time)));
      return items.length ? `<h3 class="tiny muted">${day}</h3>${items.map((item) => `<div class="schedule-row"><span class="round-icon">◷</span><span class="chip">${esc(item.time || "—")}</span><div class="row-main"><b>${esc(item.title)}</b><small>${esc(klass.name)}</small></div><button class="icon-button danger-text" data-action="delete-plan" data-id="${esc(item.id)}" aria-label="حذف برنامه">×</button></div>`).join("")}` : "";
    }).join("") : emptyState("🗓️", "برنامه‌ای ثبت نشده است. از فرم بالا جلسه‌ی هفتگی بسازید.")}
    </section>`;
}

function renderStudents() {
  const klass = currentClass();
  if (!klass) return noClassContent();
  const students = klass.students || [];
  return pageHeading(`دانش‌آموزان · ${esc(klass.name)}`, `${fa(students.length)} دانش‌آموز در این کلاس ثبت شده است.`) +
    `<section class="panel"><div class="panel-heading"><div><h2>افزودن گروهی</h2><p>هر نام را در یک خط بنویسید.</p></div></div>
      <div class="form-field"><textarea id="newStudents" rows="3" placeholder="مثلاً:\nعلی رضایی\nسارا محمدی"></textarea></div>
      <div class="toolbar" style="margin-top:10px"><button class="btn primary" data-action="add-students">افزودن دانش‌آموزان</button><input id="studentSearch" type="search" placeholder="جست‌وجوی نام..." aria-label="جست‌وجوی دانش‌آموز"></div>
      ${students.length ? students.map((student) => `<div class="student-row" data-student-name="${esc(student.name.toLocaleLowerCase())}"><span class="avatar-small">${esc(student.name.trim().charAt(0))}</span><div class="row-main"><b>${esc(student.name)}</b><small>عضو ${esc(klass.name)}</small></div><button class="icon-button danger-text" data-action="delete-student" data-id="${esc(student.id)}" aria-label="حذف ${esc(student.name)}">×</button></div>`).join("") : emptyState("🎒", "هنوز دانش‌آموزی ندارید. نام‌ها را در کادر بالا وارد کنید.")}
    </section>`;
}

function renderMeasurements() {
  const klass = currentClass();
  if (!klass) return noClassContent();
  const entries = klass.students.map((student) => {
    const list = (state.measurements[student.id] || []).slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const latest = list[0];
    const bmi = latest?.height && latest?.weight ? latest.weight / ((latest.height / 100) ** 2) : null;
    return `<tr><td><b>${esc(student.name)}</b></td><td><input type="number" min="50" max="230" step="0.1" class="note-input" data-height="${esc(student.id)}" placeholder="${latest ? esc(latest.height) : "قد cm"}"></td><td><input type="number" min="10" max="250" step="0.1" class="note-input" data-weight="${esc(student.id)}" placeholder="${latest ? esc(latest.weight) : "وزن kg"}"></td><td>${latest ? `${fa(latest.height)} / ${fa(latest.weight)} <small class="muted">(${faDate(latest.date)})</small>` : "—"}</td><td>${bmi ? fa(bmi.toFixed(1)) : "—"}</td><td><button class="btn small" data-action="save-measurement" data-student="${esc(student.id)}">ثبت</button></td></tr>`;
  }).join("");
  return pageHeading(`اندازه‌گیری‌ها · ${esc(klass.name)}`, "قد و وزن را ثبت و تغییرات دانش‌آموزان را در گذر زمان دنبال کنید.") +
    `<section class="panel"><p class="muted tiny">BMI فقط یک شاخص تقریبی است و برای کودکان و نوجوانان باید با نمودارهای رشد متناسب با سن و جنس تفسیر شود.</p>
      <div class="toolbar"><label class="form-field"><span class="sr-only">تاریخ اندازه‌گیری</span><input type="date" id="measurementDate" value="${todayISO()}"></label></div>
      ${entries ? `<div class="table-wrap"><table><thead><tr><th>دانش‌آموز</th><th>قد جدید (cm)</th><th>وزن جدید (kg)</th><th>آخرین ثبت قد / وزن</th><th>BMI تقریبی</th><th></th></tr></thead><tbody>${entries}</tbody></table></div>` : emptyState("📏", "دانش‌آموزی برای اندازه‌گیری وجود ندارد.")}
    </section>`;
}

function renderExams() {
  const klass = currentClass();
  if (!klass) return noClassContent();
  const exams = state.exams[klass.id] || [];
  const headings = exams.map((exam) => `<th>${esc(exam.name)}<small class="muted"><br>از ${fa(exam.max)}</small></th>`).join("");
  const rows = klass.students.map((student) => `<tr><td><b>${esc(student.name)}</b></td>${exams.map((exam) => {
    const value = exam.scores?.[student.id];
    return `<td><input type="number" min="0" max="${esc(exam.max)}" step="0.25" class="note-input" data-exam-score="${esc(exam.id)}" data-student="${esc(student.id)}" value="${value ?? ""}" aria-label="${esc(exam.name)}، ${esc(student.name)}"></td>`;
  }).join("")}<td id="exam-average-${esc(student.id)}">${exams.length ? averageScore(student.id, exams) : "—"}</td></tr>`).join("");
  return pageHeading(`آزمون‌ها · ${esc(klass.name)}`, "نمره‌های آزمون‌ها را جدا از ارزیابی جلسه نگه دارید.") +
    `<section class="panel"><div class="inline-form"><div class="form-field"><label for="examName">نام آزمون</label><input id="examName" placeholder="مثلاً دو سرعت"></div><div class="form-field"><label for="examMax">نمره‌ی کامل</label><input id="examMax" type="number" min="1" max="100" value="20"></div><div class="form-field"><label for="examDate">تاریخ</label><input id="examDate" type="date" value="${todayISO()}"></div><button class="btn primary" data-action="add-exam">＋ آزمون جدید</button></div>
      ${exams.length ? `<div class="table-wrap"><table><thead><tr><th>دانش‌آموز</th>${headings}<th>میانگین از ۲۰</th></tr></thead><tbody>${rows}</tbody></table></div><div class="toolbar" style="margin-top:12px">${exams.map((exam) => `<span class="chip">${esc(exam.name)} · ${faDate(exam.date)} <button class="text-btn" data-action="delete-exam" data-id="${esc(exam.id)}" aria-label="حذف آزمون">×</button></span>`).join("")}</div>` : emptyState("🏅", "هنوز آزمونی ثبت نشده؛ از فرم بالا اولین آزمون را بسازید.")}
    </section>`;
}
function averageScore(studentId, exams) {
  const scores = exams.filter((exam) => Number.isFinite(Number(exam.scores?.[studentId])) && exam.scores[studentId] !== "").map((exam) => Number(exam.scores[studentId]) / Number(exam.max || 20) * 20);
  return scores.length ? fa((scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(2)) : "—";
}

function renderReports() {
  const klass = currentClass();
  if (!klass) return noClassContent();
  const sessions = Object.keys(state.records).filter((key) => key.startsWith(`${klass.id}|`)).sort();
  const rows = klass.students.map((student) => {
    let present = 0, absent = 0, scoreTotal = 0, scoreCount = 0;
    sessions.forEach((key) => {
      const entry = state.records[key]?.attendance?.[student.id];
      if (!entry) return;
      if (entry.present) {
        present++;
        const penalty = Number(state.settings.penalty) || 0.25;
        const score = Math.max(0, 20 - penalty * (Number(!entry.uniform) + Number(!entry.warmup) + Number(!entry.active) + Number(entry.incidents || 0)));
        scoreTotal += score; scoreCount++;
      } else absent++;
    });
    const measurements = (state.measurements[student.id] || []).slice().sort((a, b) => String(b.date).localeCompare(String(a.date)));
    return `<tr><td><b>${esc(student.name)}</b></td><td>${fa(present + absent)}</td><td>${fa(present)}</td><td>${fa(absent)}</td><td>${scoreCount ? fa((scoreTotal / scoreCount).toFixed(2)) : "—"}</td><td>${measurements[0] ? `${fa(measurements[0].height)} / ${fa(measurements[0].weight)}` : "—"}</td></tr>`;
  }).join("");
  return pageHeading(`گزارش کلاسی · ${esc(klass.name)}`, `${fa(sessions.length)} جلسه‌ی ثبت‌شده · گزارش قابل چاپ و خروجی CSV`) +
    `<section class="panel"><div class="toolbar"><button class="btn" data-action="export-report">⬇ دریافت CSV</button><button class="btn" data-action="print">🖨 چاپ گزارش</button><span class="muted tiny">نمره‌ی جلسه از ۲۰ بر پایه‌ی موارد ثبت‌شده محاسبه می‌شود.</span></div>
      ${klass.students.length ? `<div class="table-wrap"><table id="reportTable"><thead><tr><th>دانش‌آموز</th><th>جلسات</th><th>حاضر</th><th>غایب</th><th>میانگین ارزیابی</th><th>آخرین قد / وزن</th></tr></thead><tbody>${rows}</tbody></table></div>` : emptyState("▤", "هنوز دانش‌آموزی برای گزارش وجود ندارد.")}
    </section>`;
}

function renderSettings() {
  const school = currentSchool();
  const klass = currentClass();
  return pageHeading("تنظیمات و پشتیبان", "مدیریت فضای کاری و نگهداری امن از اطلاعات خود.") +
    `<div class="settings-grid">
      <section class="panel"><div class="panel-heading"><div><h2>🏫 مدرسه‌ها و کلاس‌ها</h2><p>هر حساب می‌تواند چندین مدرسه و کلاس داشته باشد.</p></div></div>
        <div class="inline-form"><div class="form-field"><label for="newSchool">نام مدرسه</label><input id="newSchool" placeholder="نام مدرسه"></div><button class="btn primary" data-action="add-school">افزودن مدرسه</button></div>
        ${school ? `<div class="setting-line"><div><b>${esc(school.name)}</b><small>مدرسه‌ی انتخاب‌شده</small></div><button class="btn small danger-text" data-action="delete-school" data-id="${esc(school.id)}">حذف مدرسه</button></div>
        <div class="inline-form" style="margin-top:15px"><div class="form-field"><label for="newClass">کلاس جدید در «${esc(school.name)}»</label><input id="newClass" placeholder="مثلاً هشتم ۱"></div><button class="btn" data-action="add-class">افزودن کلاس</button></div>
        ${school.classes.map((item) => `<div class="setting-line"><div><b>${esc(item.name)}</b><small>${fa(item.students.length)} دانش‌آموز</small></div><button class="btn small danger-text" data-action="delete-class" data-id="${esc(item.id)}">حذف</button></div>`).join("")}` : emptyState("🏫", "برای افزودن کلاس ابتدا مدرسه بسازید.")}
      </section>
      <section class="panel"><div class="panel-heading"><div><h2>⚙️ تنظیمات ارزیابی</h2><p>روش محاسبه‌ی نمره‌ی جلسه را تنظیم کنید.</p></div></div>
        <div class="setting-line"><div><b>جریمه‌ی هر مورد</b><small>لباس، گرم‌کردن، فعالیت یا بی‌نظمی</small></div><input id="penalty" type="number" min="0" max="5" step="0.25" value="${esc(state.settings.penalty ?? .25)}"></div>
        <div class="setting-line"><div><b>پوسته‌ی برنامه</b><small>نمایش روشن یا تیره</small></div><select id="themeSelect"><option value="light"${state.settings.theme === "light" ? " selected" : ""}>روشن</option><option value="dark"${state.settings.theme === "dark" ? " selected" : ""}>تیره</option></select></div>
      </section>
      <section class="panel"><div class="panel-heading"><div><h2>💾 نسخه‌ی پشتیبان</h2><p>فایل پشتیبان را در جای امنی نگه دارید.</p></div></div>
        <div class="setting-line"><div><b>دانلود پشتیبان</b><small>همه‌ی داده‌ها در قالب JSON</small></div><button class="btn small" data-action="backup">⬇ دریافت</button></div>
        <div class="setting-line"><div><b>بازیابی پشتیبان</b><small>داده‌های فعلی با فایل جایگزین می‌شوند.</small></div><label class="btn small">انتخاب فایل<input id="restoreFile" type="file" accept=".json,application/json" hidden></label></div>
        <div class="setting-line"><div><b>پاک‌سازی اطلاعات</b><small>این کار قابل بازگشت نیست.</small></div><button class="btn small danger-text" data-action="wipe">پاک‌سازی</button></div>
      </section>
      <section class="panel"><div class="panel-heading"><div><h2>☁️ حساب و همگام‌سازی</h2><p>${currentUser ? `واردشده با ${esc(currentUser.email)}` : "حالت مهمان، اطلاعات فقط روی همین دستگاه ذخیره می‌شود."}</p></div></div>
        <div class="setting-line"><div><b>${currentUser ? "خروج از حساب" : "همگام‌سازی ابری"}</b><small>${currentUser ? "پس از خروج، داده‌های محلی دستگاه باقی می‌مانند." : "با ورود به حساب، داده‌ها بین دستگاه‌ها همگام می‌شوند."}</small></div><button class="btn small" data-action="${currentUser ? "signout" : "cloud-login"}">${currentUser ? "خروج" : "ورود / ثبت‌نام"}</button></div>
        <p class="muted tiny">نسخه‌ی آفلاین همچنان قابل استفاده است. داده‌های ابری با سیاست دسترسی Supabase فقط به حساب مالک محدود شده‌اند.</p>
      </section>
    </div>`;
}

function commitAttendanceDraft() {
  const klass = currentClass();
  if (!klass || !attendanceDraftKey) return;
  const note = $("sessionNote")?.value || state.records[attendanceDraftKey]?.note || "";
  state.records[attendanceDraftKey] = {
    attendance: structuredClone(attendanceDraft),
    note,
    updatedAt: new Date().toISOString()
  };
  persistLocal();
}

function downloadFile(filename, content, type) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1200);
}
function exportReport() {
  const klass = currentClass();
  if (!klass) return;
  const records = Object.keys(state.records).filter((key) => key.startsWith(`${klass.id}|`));
  const rows = [["دانش‌آموز", "جلسات", "حاضر", "غایب", "میانگین ارزیابی", "آخرین قد cm", "آخرین وزن kg"]];
  klass.students.forEach((student) => {
    let present = 0, absent = 0, total = 0, count = 0;
    records.forEach((key) => {
      const entry = state.records[key]?.attendance?.[student.id];
      if (!entry) return;
      if (!entry.present) { absent++; return; }
      present++;
      total += Math.max(0, 20 - Number(state.settings.penalty || .25) * (Number(!entry.uniform) + Number(!entry.warmup) + Number(!entry.active) + Number(entry.incidents || 0)));
      count++;
    });
    const latest = (state.measurements[student.id] || []).slice().sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
    rows.push([student.name, present + absent, present, absent, count ? (total / count).toFixed(2) : "", latest?.height || "", latest?.weight || ""]);
  });
  const csv = "\uFEFF" + rows.map((row) => row.map((item) => `"${String(item).replace(/"/g, '""')}"`).join(",")).join("\r\n");
  downloadFile(`report-${todayISO()}.csv`, csv, "text/csv;charset=utf-8");
}

async function syncToCloud() {
  if (!currentUser || !online) return false;
  setSyncStatus("saving");
  const dataToSave = structuredClone(state);
  const updatedAt = dataToSave.updatedAt || new Date().toISOString();
  const { error } = await supabase.from("app_data").upsert({
    user_id: currentUser.id, data: dataToSave, updated_at: updatedAt
  }, { onConflict: "user_id" });
  if (error) {
    console.error("Cloud sync failed", error);
    setSyncStatus("error");
    showToast(`ذخیره‌ی ابری ناموفق بود: ${error.message}`);
    return false;
  }
  lastCloudUpdate = updatedAt;
  setSyncStatus("online");
  return true;
}

async function loadCloudData(user) {
  currentUser = user;
  online = true;
  const local = safeLocalRead(storageKey(user));
  setSyncStatus("saving", "دریافت اطلاعات حساب");
  const { data, error } = await supabase.from("app_data").select("data, updated_at").eq("user_id", user.id).maybeSingle();
  if (error) throw error;
  let synced = true;
  if (data?.data) {
    state = migrateData(data.data);
    lastCloudUpdate = data.updated_at || state.updatedAt;
    try { localStorage.setItem(storageKey(user), JSON.stringify(state)); }
    catch (storageError) { console.error("Could not cache cloud data locally", storageError); }
  } else {
    state = local || blankData();
    if (local) synced = await syncToCloud();
  }
  selectedSchoolId = ""; selectedClassId = "";
  $("authView").hidden = true; $("appView").hidden = false;
  updateAccountDisplay();
  applyTheme();
  subscribeToCloud(user);
  if (synced) setSyncStatus("online");
  render();
}

function subscribeToCloud(user) {
  if (realtimeChannel) supabase.removeChannel(realtimeChannel);
  realtimeChannel = supabase.channel(`app-data-${user.id}`)
    .on("postgres_changes", {
      event: "*", schema: "public", table: "app_data", filter: `user_id=eq.${user.id}`
    }, (payload) => {
      const row = payload.new;
      if (!row?.data || !row.updated_at || row.updated_at <= lastCloudUpdate) return;
      lastCloudUpdate = row.updated_at;
      state = migrateData(row.data);
      try { localStorage.setItem(storageKey(), JSON.stringify(state)); }
      catch (error) { console.error("Could not cache synced data", error); }
      setSyncStatus("online");
      render();
      showToast("تغییرات دستگاه دیگر همگام شد.");
    }).subscribe((status) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.error("Cloud live updates could not connect", status);
        setSyncStatus("error", "همگام‌سازی زنده قطع است");
      }
    });
}

function updateAccountDisplay() {
  const email = currentUser?.email || "";
  $("userLabel").textContent = email || "کاربر مهمان";
  $("userDetail").textContent = email ? "همگام‌سازی ابری" : "ذخیره‌ی محلی";
  $("userAvatar").textContent = email ? email.charAt(0).toLocaleUpperCase() : "و";
}

function applyTheme() {
  document.documentElement.dataset.theme = state.settings.theme === "dark" ? "dark" : "light";
}

function showAuth(errorText = "") {
  $("appView").hidden = true;
  $("authView").hidden = false;
  $("authError").textContent = errorText;
  if (!cloudConfigured()) {
    $("authDescription").textContent = "برای فعال‌کردن فضای ابری، ابتدا آدرس و کلید عمومی پروژه‌ی Supabase را در config.js وارد کنید.";
    $("authSubmit").disabled = true;
    $("authReset").disabled = true;
  }
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  if (!supabase) return showAuth("پیکربندی Supabase انجام نشده است.");
  const email = $("authEmail").value.trim();
  const password = $("authPassword").value;
  const mode = $("authSubmit").dataset.mode || "login";
  const isSignup = mode === "signup";
  $("authSubmit").disabled = true;
  $("authError").textContent = "";
  try {
    if (mode === "recovery") {
      const { data, error } = await supabase.auth.updateUser({ password });
      if (error) throw error;
      if (data.user) await loadCloudData(data.user);
      showToast("رمز عبور تغییر کرد.");
      return;
    }
    const result = isSignup
      ? await supabase.auth.signUp({ email, password })
      : await supabase.auth.signInWithPassword({ email, password });
    if (result.error) throw result.error;
    if (isSignup && !result.data.session) {
      $("authError").textContent = "حساب ساخته شد. ایمیل تأیید را بررسی کنید، سپس وارد شوید.";
      $("authSubmit").dataset.mode = "login";
      $("authSubmit").textContent = "ورود امن";
      $("authTitle").textContent = "ورود به حساب";
      return;
    }
    if (result.data.user) await loadCloudData(result.data.user);
  } catch (error) {
    console.error("Authentication failed", error);
    showAuth(error.message || "ورود ناموفق بود. اطلاعات را بررسی کنید.");
  } finally {
    $("authSubmit").disabled = false;
  }
}

function showPasswordRecovery() {
  showAuth();
  $("authSubmit").dataset.mode = "recovery";
  $("authSubmit").textContent = "ذخیره‌ی رمز جدید";
  $("authTitle").textContent = "تغییر رمز عبور";
  $("authEyebrow").textContent = "بازیابی حساب";
  $("authDescription").textContent = "رمز عبور جدید خود را وارد کنید.";
  document.querySelector('label[for="authPassword"]').textContent = "رمز جدید";
  $("authPassword").value = "";
  $("authPassword").autocomplete = "new-password";
}

async function signOut() {
  if (!currentUser) return;
  if (!window.confirm("از حساب خارج شوید؟ اطلاعات ابری حذف نمی‌شوند.")) return;
  if (realtimeChannel) supabase.removeChannel(realtimeChannel);
  const { error } = await supabase.auth.signOut();
  if (error) {
    console.error("Sign out failed", error);
    showToast(`خروج ناموفق بود: ${error.message}`);
    return;
  }
  currentUser = null; online = false; realtimeChannel = null;
  state = safeLocalRead("pe-fitness-guest-v3") || blankData();
  updateAccountDisplay(); showAuth(); showToast("از حساب خارج شدید.");
}

function startOffline() {
  currentUser = null; online = false;
  state = safeLocalRead(storageKey(null)) || safeLocalRead("pe-fitness-v2") || safeLocalRead("pe1") || blankData();
  $("authView").hidden = true; $("appView").hidden = false;
  updateAccountDisplay(); setSyncStatus("offline"); applyTheme(); render();
}

function saveMeasurement(studentId) {
  const height = Number(document.querySelector(`[data-height="${CSS.escape(studentId)}"]`)?.value);
  const weight = Number(document.querySelector(`[data-weight="${CSS.escape(studentId)}"]`)?.value);
  if (!(height >= 50 && height <= 230 && weight >= 10 && weight <= 250)) {
    showToast("قد (۵۰ تا ۲۳۰) و وزن (۱۰ تا ۲۵۰) را درست وارد کنید.");
    return;
  }
  const date = $("measurementDate")?.value || todayISO();
  (state.measurements[studentId] ||= []).push({ id: uid(), date, height, weight });
  persistLocal(); render(); showToast("اندازه‌گیری ذخیره شد.");
}

function clickAction(action, button) {
  const klass = currentClass();
  if (action === "toggle-attendance") {
    const entry = attendanceDraft[button.dataset.student];
    if (entry) {
      const field = button.dataset.field;
      entry[field] = !entry[field];
      if (field === "present" && !entry.present) {
        entry.uniform = false; entry.warmup = false; entry.active = false;
      }
      commitAttendanceDraft();
      render();
    }
  } else if (action === "incident") {
    const entry = attendanceDraft[button.dataset.student];
    if (entry) { entry.incidents = Number(entry.incidents || 0) + 1; commitAttendanceDraft(); render(); }
  } else if (action === "mark-all") {
    Object.values(attendanceDraft).forEach((entry) => { entry.present = true; });
    commitAttendanceDraft();
    render();
  } else if (action === "show-absent") {
    document.querySelectorAll(".table-wrap tbody tr").forEach((row) => {
      row.hidden = row.querySelector(".check-btn.absent") === null;
    });
  } else if (action === "attendance-today") {
    attendanceDate = todayISO(); attendanceDraftKey = ""; render();
  } else if (action === "save-attendance") {
    commitAttendanceDraft(); render(); showToast("جلسه ذخیره شد.");
  } else if (action === "add-plan") {
    const title = $("planTitle").value.trim();
    if (!title) return showToast("موضوع جلسه را وارد کنید.");
    (state.plans[klass.id] ||= []).push({ id: uid(), day: Number($("planDay").value), time: $("planTime").value, title });
    persistLocal(); render(); showToast("برنامه اضافه شد.");
  } else if (action === "delete-plan") {
    state.plans[klass.id] = (state.plans[klass.id] || []).filter((item) => item.id !== button.dataset.id);
    persistLocal(); render(); showToast("برنامه حذف شد.");
  } else if (action === "add-students") {
    const names = $("newStudents").value.split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
    if (!names.length) return showToast("نام دانش‌آموزان را بنویسید.");
    const existing = new Set(klass.students.map((student) => student.name.trim().toLocaleLowerCase()));
    const unique = names.filter((name) => {
      const key = name.toLocaleLowerCase();
      if (existing.has(key)) return false;
      existing.add(key); return true;
    });
    unique.forEach((name) => klass.students.push({ id: uid(), name }));
    persistLocal(); render(); showToast(`${fa(unique.length)} دانش‌آموز اضافه شد.`);
  } else if (action === "delete-student") {
    const student = klass.students.find((item) => item.id === button.dataset.id);
    if (!student || !window.confirm(`دانش‌آموز «${student.name}» حذف شود؟`)) return;
    klass.students = klass.students.filter((item) => item.id !== student.id);
    persistLocal(); render(); showToast("دانش‌آموز حذف شد.");
  } else if (action === "save-measurement") {
    saveMeasurement(button.dataset.student);
  } else if (action === "add-exam") {
    const name = $("examName").value.trim();
    const max = Number($("examMax").value);
    if (!name || !(max > 0 && max <= 100)) return showToast("نام آزمون و نمره‌ی کامل معتبر وارد کنید.");
    (state.exams[klass.id] ||= []).push({ id: uid(), name, max, date: $("examDate").value || todayISO(), scores: {} });
    persistLocal(); render(); showToast("آزمون اضافه شد.");
  } else if (action === "delete-exam") {
    if (!window.confirm("این آزمون و نمره‌های آن حذف شوند؟")) return;
    state.exams[klass.id] = (state.exams[klass.id] || []).filter((exam) => exam.id !== button.dataset.id);
    persistLocal(); render();
  } else if (action === "export-report") {
    exportReport();
  } else if (action === "print") {
    window.print();
  } else if (action === "add-school") {
    const name = $("newSchool").value.trim();
    if (!name) return showToast("نام مدرسه را وارد کنید.");
    const school = { id: uid(), name, classes: [] };
    state.schools.push(school); selectedSchoolId = school.id; selectedClassId = "";
    persistLocal(); render(); showToast("مدرسه اضافه شد.");
  } else if (action === "add-class") {
    const name = $("newClass").value.trim();
    if (!name || !currentSchool()) return showToast("نام کلاس را وارد کنید.");
    const created = { id: uid(), name, students: [] };
    currentSchool().classes.push(created); selectedClassId = created.id;
    persistLocal(); render(); showToast("کلاس اضافه شد.");
  } else if (action === "delete-class") {
    if (!window.confirm("کلاس و اطلاعات مرتبط با آن حذف شوند؟")) return;
    const target = button.dataset.id;
    currentSchool().classes = currentSchool().classes.filter((item) => item.id !== target);
    delete state.plans[target]; delete state.exams[target];
    Object.keys(state.records).forEach((key) => { if (key.startsWith(`${target}|`)) delete state.records[key]; });
    persistLocal(); render();
  } else if (action === "delete-school") {
    if (!window.confirm("مدرسه و کلاس‌های آن حذف شوند؟ این کار قابل بازگشت نیست.")) return;
    const target = button.dataset.id;
    const removed = state.schools.find((item) => item.id === target);
    const classIds = (removed?.classes || []).map((item) => item.id);
    const studentIds = (removed?.classes || []).flatMap((item) => item.students.map((student) => student.id));
    state.schools = state.schools.filter((item) => item.id !== target);
    classIds.forEach((id) => { delete state.plans[id]; delete state.exams[id]; });
    Object.keys(state.records).forEach((key) => { if (classIds.some((id) => key.startsWith(`${id}|`))) delete state.records[key]; });
    studentIds.forEach((id) => delete state.measurements[id]);
    selectedSchoolId = ""; selectedClassId = "";
    persistLocal(); render();
  } else if (action === "backup") {
    downloadFile(`hamrah-varzesh-${todayISO()}.json`, JSON.stringify(state, null, 2), "application/json");
    showToast("فایل پشتیبان دانلود شد.");
  } else if (action === "wipe") {
    if (!window.confirm("تمام اطلاعات این حساب/دستگاه حذف شود؟ این کار قابل بازگشت نیست.")) return;
    state = blankData(); selectedSchoolId = ""; selectedClassId = "";
    persistLocal(); render(); showToast("اطلاعات پاک شد.");
  } else if (action === "signout") {
    signOut();
  } else if (action === "cloud-login") {
    showAuth();
  } else if (action === "go-class") {
    selectedSchoolId = button.dataset.school;
    selectedClassId = button.dataset.class;
    activePage = "attendance";
    attendanceDate = todayISO(); attendanceDraftKey = "";
    render();
  }
}

document.addEventListener("click", (event) => {
  const pageButton = event.target.closest("[data-page]");
  if (pageButton) {
    activePage = pageButton.dataset.page;
    $("sidebar").classList.remove("open"); $("backdrop").hidden = true;
    render(); return;
  }
  const button = event.target.closest("[data-action]");
  if (button) clickAction(button.dataset.action, button);
});
document.addEventListener("input", (event) => {
  const target = event.target;
  if (target.id === "attendanceSearch") {
    const query = target.value.trim().toLocaleLowerCase();
    document.querySelectorAll(".table-wrap tbody tr").forEach((row) => {
      row.hidden = !row.cells[0].textContent.toLocaleLowerCase().includes(query);
    });
  }
  if (target.id === "studentSearch") {
    const query = target.value.trim().toLocaleLowerCase();
    document.querySelectorAll("[data-student-name]").forEach((row) => { row.hidden = !row.dataset.studentName.includes(query); });
  }
  if (target.dataset.action === "attendance-note") {
    const entry = attendanceDraft[target.dataset.student];
    if (entry) { entry.note = target.value; commitAttendanceDraft(); }
  }
  if (target.dataset.examScore) {
    const exams = state.exams[currentClass()?.id] || [];
    const exam = exams.find((item) => item.id === target.dataset.examScore);
    if (!exam) return;
    const value = target.value === "" ? "" : Number(target.value);
    if (value !== "" && (value < 0 || value > exam.max)) {
      target.setCustomValidity(`نمره باید بین ۰ تا ${exam.max} باشد.`);
      target.reportValidity();
      return;
    }
    target.setCustomValidity("");
    (exam.scores ||= {})[target.dataset.student] = value;
    persistLocal();
    const average = document.getElementById(`exam-average-${CSS.escape(target.dataset.student)}`);
    if (average) average.textContent = averageScore(target.dataset.student, exams);
  }
});
document.addEventListener("change", (event) => {
  const target = event.target;
  if (target.id === "schoolSelect") {
    selectedSchoolId = target.value; selectedClassId = ""; attendanceDraftKey = ""; render();
  } else if (target.id === "classSelect") {
    selectedClassId = target.value; attendanceDraftKey = ""; render();
  } else if (target.id === "attendanceDate") {
    attendanceDate = target.value || todayISO(); attendanceDraftKey = ""; render();
  } else if (target.id === "themeSelect") {
    state.settings.theme = target.value; persistLocal(); applyTheme();
  } else if (target.id === "penalty") {
    const value = Number(target.value);
    if (!Number.isFinite(value) || value < 0 || value > 5) return showToast("جریمه باید بین صفر و ۵ باشد.");
    state.settings.penalty = value; persistLocal(); showToast("تنظیمات ارزیابی ذخیره شد.");
  } else if (target.id === "restoreFile" && target.files?.[0]) {
    const file = target.files[0];
    file.text().then((text) => {
      const imported = migrateData(JSON.parse(text));
      if (!Array.isArray(imported.schools)) throw new Error("فایل پشتیبان معتبر نیست.");
      if (!window.confirm("اطلاعات فعلی با فایل پشتیبان جایگزین شوند؟")) return;
      state = imported; selectedSchoolId = ""; selectedClassId = "";
      persistLocal(); render(); showToast("پشتیبان بازیابی شد.");
    }).catch((error) => {
      console.error("Backup restore failed", error);
      showToast(`بازیابی پشتیبان ناموفق بود: ${error.message}`);
    });
  }
});

$("menuButton").addEventListener("click", () => {
  $("sidebar").classList.add("open"); $("backdrop").hidden = false;
});
$("backdrop").addEventListener("click", () => {
  $("sidebar").classList.remove("open"); $("backdrop").hidden = true;
});
$("themeButton").addEventListener("click", () => {
  state.settings.theme = state.settings.theme === "dark" ? "light" : "dark";
  applyTheme(); persistLocal();
});
$("accountButton").addEventListener("click", () => {
  if (currentUser) signOut();
  else showAuth();
});
$("authForm").addEventListener("submit", handleAuthSubmit);
$("authToggle").addEventListener("click", () => {
  const signup = $("authSubmit").dataset.mode !== "signup";
  $("authSubmit").dataset.mode = signup ? "signup" : "login";
  $("authSubmit").textContent = signup ? "ساخت حساب" : "ورود امن";
  $("authTitle").textContent = signup ? "ساخت حساب جدید" : "ورود به حساب";
  $("authEyebrow").textContent = signup ? "شروع کنید" : "خوش آمدید";
  $("authDescription").textContent = signup ? "با ایمیل خود حسابی امن بسازید." : "برای دسترسی به اطلاعات ابری خود وارد شوید.";
  $("authPassword").autocomplete = signup ? "new-password" : "current-password";
  $("authError").textContent = "";
});
$("authReset").addEventListener("click", async () => {
  if (!supabase) return;
  const email = $("authEmail").value.trim();
  if (!email) return showAuth("ابتدا ایمیل خود را وارد کنید.");
  const { error } = await supabase.auth.resetPasswordForEmail(email);
  if (error) {
    console.error("Password reset request failed", error);
    return showAuth(error.message);
  }
  showAuth("لینک بازنشانی رمز برای ایمیل شما ارسال شد.");
});
$("offlineButton").addEventListener("click", startOffline);

async function boot() {
  const legacy = safeLocalRead("pe-fitness-v2") || safeLocalRead("pe1");
  if (legacy && !safeLocalRead(storageKey(null))) {
    try { localStorage.setItem(storageKey(null), JSON.stringify(legacy)); }
    catch (error) { console.error("Could not migrate local data", error); }
  }
  const local = safeLocalRead(storageKey(null));
  state = local || blankData();
  applyTheme();
  updateAccountDisplay();
  if (!hasSupabaseConfig()) {
    startOffline();
    return;
  }
  try {
    await loadSupabaseSdk();
  } catch (error) {
    console.error("Could not load cloud client", error);
    showAuth(`${error.message} می‌توانید در حالت آفلاین ادامه دهید.`);
    return;
  }
  const config = window.APP_CONFIG;
  supabase = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
  });
  const { data, error } = await supabase.auth.getSession();
  if (error) {
    console.error("Could not restore sign-in session", error);
    return showAuth(error.message);
  }
  if (data.session?.user) {
    try { await loadCloudData(data.session.user); }
    catch (cloudError) {
      console.error("Could not load cloud data", cloudError);
      currentUser = data.session.user;
      state = safeLocalRead(storageKey(currentUser)) || blankData();
      $("authView").hidden = true; $("appView").hidden = false;
      updateAccountDisplay(); setSyncStatus("error");
      render(); showToast(`دریافت داده‌ی ابری ناموفق بود: ${cloudError.message}`);
    }
  } else showAuth();
  supabase.auth.onAuthStateChange((event, session) => {
    if (!session) return;
    if (event === "PASSWORD_RECOVERY") {
      queueMicrotask(showPasswordRecovery);
      return;
    }
    if (currentUser?.id !== session.user.id) {
      queueMicrotask(() => loadCloudData(session.user).catch((cloudError) => {
        console.error("Sign-in cloud load failed", cloudError);
        showAuth(cloudError.message);
      }));
    }
  });
}

boot().catch((error) => {
  console.error("Application startup failed", error);
  showAuth(`برنامه راه‌اندازی نشد: ${error.message}`);
});
