require('dotenv').config(); // .env 설정 읽기
const session = require('express-session'); // 세션 도구 불러오기

const db = require('./db');
const scheduler = require('./scheduler');           // MySQL 연결 불러오기
const bcrypt = require('bcryptjs');   // 비밀번호 해시 도구 불러오기

const express = require('express');
const path = require('path');
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const demoFullWeekUsername = process.env.DEMO_FULL_WEEK_USERNAME?.trim();
app.use(express.json());
app.use(session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: 'lax',
        maxAge: 1000 * 60 * 60 * 24 // 로그인 상태를 최대 1일 유지
    }
}));
app.use(express.static(__dirname));

const dayIndexes = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 };

function formatLocalDate(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function getCurrentWeekDates(todayDate) {
    const monday = new Date(todayDate);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    return Array.from({ length: 7 }, (_, index) => {
        const date = new Date(monday);
        date.setDate(monday.getDate() + index);
        return formatLocalDate(date);
    });
}

function getScheduleContext(subjects, weeklySlots, now = new Date()) {
    const todayDate = new Date(now);
    todayDate.setHours(0, 0, 0, 0);
    const today = formatLocalDate(todayDate);
    const weekDates = getCurrentWeekDates(todayDate);
    const latestExamDate = subjects.reduce(
        (latest, subject) => subject.exam_date > latest ? subject.exam_date : latest,
        subjects[0].exam_date
    );
    const availableSlots = weeklySlots
        .filter((slot) => weekDates[dayIndexes[slot.day_of_week]] <= latestExamDate)
        .map((slot) => ({
            studyDate: weekDates[dayIndexes[slot.day_of_week]],
            startHour: Number(slot.start_hour)
        }));
    const currentHour = now.getHours();
    const futureSlots = availableSlots.filter((slot) =>
        slot.studyDate > today || (slot.studyDate === today && slot.startHour > currentHour)
    );

    return {
        today,
        todayDate,
        currentHour,
        weekDates,
        // 주간 배정 우선순위는 이번 주 안에서 월요일 기준으로 고정합니다.
        priorityDate: weekDates[0],
        availableSlots,
        futureSlots,
        recurringSlots: weeklySlots.map((slot) => ({
            dayIndex: dayIndexes[slot.day_of_week],
            startHour: Number(slot.start_hour)
        }))
    };
}

function toSchedulerSubjects(subjects, { clearTemporaryBonus = false } = {}) {
    return subjects.map((subject) => ({
        id: Number(subject.id),
        name: subject.name,
        examDate: subject.exam_date,
        importance: Number(subject.importance),
        studyNeed: Number(subject.study_need),
        temporaryNeedBonus: clearTemporaryBonus ? 0 : Number(subject.temporary_need_bonus),
        permanentNeedBonus: Number(subject.permanent_need_bonus)
    }));
}

function includeScheduledSubjectsInAllocations(allocations, subjects, savedSchedule, today) {
    const visibleAllocations = [...allocations];
    const includedIds = new Set(visibleAllocations.map((subject) => Number(subject.id)));
    const assignedCounts = new Map();
    for (const item of savedSchedule) {
        const subjectId = Number(item.subjectId);
        assignedCounts.set(subjectId, (assignedCounts.get(subjectId) || 0) + 1);
    }

    for (const [subjectId, assignedSlots] of assignedCounts) {
        if (includedIds.has(subjectId)) continue;
        const source = subjects.find((subject) => Number(subject.id) === subjectId);
        if (!source) continue;
        const schedulerSubject = toSchedulerSubjects([source])[0];
        visibleAllocations.push({
            ...scheduler.calculatePriority(schedulerSubject, today),
            allocatedSlots: assignedSlots,
            weeklyTargetSlots: assignedSlots,
            fixedSlots: assignedSlots
        });
    }
    return visibleAllocations;
}

async function replaceFutureSchedule(connection, userId, today, currentHour, schedule) {
    await connection.execute(
        `DELETE FROM scheduled_study_slots
         WHERE user_id = ?
           AND (study_date > ? OR (study_date = ? AND start_hour > ?))`,
        [userId, today, today, currentHour]
    );
    if (schedule.length > 0) {
        const rows = schedule.map((item) => [
            userId,
            item.studyDate,
            item.startHour,
            item.subjectId,
            item.subjectName
        ]);
        await connection.query(
            `INSERT INTO scheduled_study_slots
                (user_id, study_date, start_hour, subject_id, subject_name)
             VALUES ?`,
            [rows]
        );
    }
}

async function getSavedWeekSchedule(userId, weekDates) {
    const [rows] = await db.execute(
        `SELECT DATE_FORMAT(study_date, '%Y-%m-%d') AS study_date,
                start_hour, subject_id, subject_name
         FROM scheduled_study_slots
         WHERE user_id = ? AND study_date BETWEEN ? AND ?
         ORDER BY study_date, start_hour`,
        [userId, weekDates[0], weekDates[6]]
    );
    return rows.map((row) => ({
        studyDate: row.study_date,
        startHour: Number(row.start_hour),
        subjectId: Number(row.subject_id),
        subjectName: row.subject_name
    }));
}

async function getWeeklyScheduleState(userId, weekStart) {
    const [rows] = await db.execute(
        `SELECT generation_type, allocation_slot_count, scheduled_slot_count,
                needs_replan, makeup_requests
         FROM weekly_schedule_state
         WHERE user_id = ? AND week_start = ?`,
        [userId, weekStart]
    );
    if (rows.length === 0) return null;
    let makeupRequests = rows[0].makeup_requests;
    if (typeof makeupRequests === 'string') {
        makeupRequests = JSON.parse(makeupRequests);
    }
    return {
        generationType: rows[0].generation_type,
        allocationSlotCount: Number(rows[0].allocation_slot_count),
        scheduledSlotCount: Number(rows[0].scheduled_slot_count),
        needsReplan: Number(rows[0].needs_replan) === 1,
        makeupRequests: Array.isArray(makeupRequests) ? makeupRequests : []
    };
}

async function saveWeeklyScheduleState(
    connection,
    userId,
    weekStart,
    generationType,
    allocationSlotCount,
    scheduledSlotCount,
    makeupRequests = null
) {
    await connection.execute(
        `INSERT INTO weekly_schedule_state
            (user_id, week_start, generation_type, allocation_slot_count,
             scheduled_slot_count, needs_replan, makeup_requests)
         VALUES (?, ?, ?, ?, ?, 0, ?)
         ON DUPLICATE KEY UPDATE
            generation_type = VALUES(generation_type),
            allocation_slot_count = VALUES(allocation_slot_count),
            scheduled_slot_count = VALUES(scheduled_slot_count),
            makeup_requests = COALESCE(VALUES(makeup_requests), weekly_schedule_state.makeup_requests),
            needs_replan = 0`,
        [
            userId,
            weekStart,
            generationType,
            allocationSlotCount,
            scheduledSlotCount,
            makeupRequests === null ? null : JSON.stringify(makeupRequests)
        ]
    );
}

async function markCurrentAndFutureSchedulesForReplan(connection, userId) {
    const currentWeekStart = getCurrentWeekDates(new Date())[0];
    await connection.execute(
        `UPDATE weekly_schedule_state
         SET needs_replan = 1
         WHERE user_id = ? AND week_start >= ?`,
        [userId, currentWeekStart]
    );
}

function hasPassed(slot, context) {
    return slot.studyDate < context.today ||
        (slot.studyDate === context.today && slot.startHour <= context.currentHour);
}

async function getWeekScheduleSnapshot(userId, context) {
    // 과거 칸은 DB에 실제로 저장된 배정만 사용합니다. 누락된 칸을 추측해 만들지 않습니다.
    return getSavedWeekSchedule(userId, context.weekDates);
}

async function applyPendingBonusesForNewWeek(userId, weekStart) {
    const connection = await db.getConnection();
    try {
        await connection.beginTransaction();
        const [pendingBonuses] = await connection.execute(
            `SELECT subject_id, SUM(bonus_amount) AS bonus_amount
             FROM pending_permanent_bonuses
             WHERE user_id = ? AND source_week_start < ?
             GROUP BY subject_id`,
            [userId, weekStart]
        );
        for (const pending of pendingBonuses) {
            await connection.execute(
                `UPDATE subjects
                 SET permanent_need_bonus = permanent_need_bonus + ?
                 WHERE id = ? AND user_id = ?`,
                [Number(pending.bonus_amount), Number(pending.subject_id), userId]
            );
        }
        await connection.execute(
            `DELETE FROM pending_permanent_bonuses
             WHERE user_id = ? AND source_week_start < ?`,
            [userId, weekStart]
        );
        await connection.execute(
            'UPDATE subjects SET temporary_need_bonus = 0 WHERE user_id = ?',
            [userId]
        );
        await connection.execute(
            `UPDATE weekly_schedule_state
             SET makeup_requests = NULL
             WHERE user_id = ? AND week_start < ?`,
            [userId, weekStart]
        );
        await connection.commit();
    } catch (error) {
        await connection.rollback();
        throw error;
    } finally {
        connection.release();
    }
}

function getFixedSchedule(schedule, context) {
    return schedule.filter((item) => hasPassed(item, context));
}

function hasStaleFutureAssignments(schedule, subjects, context) {
    const subjectsById = new Map(subjects.map((subject) => [
        Number(subject.id),
        String(subject.name)
    ]));

    return schedule.some((item) => {
        if (hasPassed(item, context)) return false;
        return subjectsById.get(Number(item.subjectId)) !== String(item.subjectName);
    });
}

function hasOrphanedPastAssignmentsUnderTarget(schedule, subjects, allocationSlotCount, context) {
    const subjectsById = new Map(subjects.map((subject) => [
        Number(subject.id),
        String(subject.name)
    ]));
    const hasOrphanedPast = schedule.some((item) =>
        hasPassed(item, context) &&
        subjectsById.get(Number(item.subjectId)) !== String(item.subjectName)
    );
    if (!hasOrphanedPast) return false;

    const activeSubjects = toSchedulerSubjects(subjects)
        .filter((subject) => subject.examDate > context.today);
    const targets = scheduler.distributeDeadlineSlots(
        activeSubjects,
        allocationSlotCount,
        context.priorityDate,
        context.availableSlots,
        schedule
    );
    const assignedCounts = new Map();
    for (const item of schedule) {
        const id = Number(item.subjectId);
        assignedCounts.set(id, (assignedCounts.get(id) || 0) + 1);
    }

    return targets.some((subject) =>
        subject.allocatedSlots > (assignedCounts.get(subject.id) || 0) &&
        context.futureSlots.some((slot) => slot.studyDate < subject.examDate)
    );
}

function getReplanAllocationContext(
    allocationSlotCount,
    slotsToGenerate,
    fixedSchedule,
    subjects,
    availableSlots,
    today
) {
    const firstGeneratedDate = slotsToGenerate[0]?.studyDate || today;
    const schedulableSubjects = toSchedulerSubjects(subjects)
        .filter((subject) => subject.examDate > firstGeneratedDate)
        .map((subject) => [subject.id, subject.name]);
    const schedulableSubjectNames = new Map(schedulableSubjects);
    const availableSlotKeys = new Set(availableSlots.map((slot) =>
        `${slot.studyDate}_${slot.startHour}`
    ));
    const allocationFixedSchedule = fixedSchedule.filter((item) =>
        schedulableSubjectNames.get(Number(item.subjectId)) === String(item.subjectName)
    );

    // 삭제 후 남겨 둔 과거 칸은 이번 주의 과목별 배정 용량에서 제외합니다.
    // 그렇지 않으면 그 칸 수만큼 초과된 것으로 계산되어 낮은 우선순위 과목이 0시간이 될 수 있습니다.
    const fixedSlotsForRemovedSubjects = fixedSchedule.filter((item) =>
        availableSlotKeys.has(`${item.studyDate}_${item.startHour}`) &&
        schedulableSubjectNames.get(Number(item.subjectId)) !== String(item.subjectName)
    ).length;

    return {
        allocationSlotCount: Math.max(
            slotsToGenerate.length,
            Number(allocationSlotCount) - fixedSlotsForRemovedSubjects
        ),
        fixedSchedule: allocationFixedSchedule
    };
}

function getNextDateKey(dateKey) {
    const [year, month, day] = dateKey.split('-').map(Number);
    const date = new Date(year, month - 1, day);
    date.setDate(date.getDate() + 1);
    return formatLocalDate(date);
}

function getProtectedSundaySchedule(schedule, subjects, context) {
    const sunday = context.weekDates[6];
    const nextMonday = getNextDateKey(sunday);
    const mondayExamSubjectIds = new Set(subjects
        .filter((subject) => subject.exam_date === nextMonday)
        .map((subject) => Number(subject.id)));

    return schedule.filter((item) =>
        item.studyDate === sunday &&
        !hasPassed(item, context) &&
        mondayExamSubjectIds.has(item.subjectId)
    );
}

function getMissingPastSlots(availableSlots, savedSchedule, subjects, context) {
    const savedKeys = new Set(savedSchedule.map((item) =>
        `${item.studyDate}_${item.startHour}`
    ));

    return availableSlots.filter((slot) =>
        hasPassed(slot, context) &&
        !savedKeys.has(`${slot.studyDate}_${slot.startHour}`) &&
        subjects.some((subject) => subject.exam_date > slot.studyDate)
    );
}
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({
            message: '아이디와 비밀번호를 입력해 주세요.'
        });
    }

    try {
        const [users] = await db.execute(
            'SELECT id, username, password_hash FROM users WHERE username = ?',
            [username]
        );
        if (users.length === 0) {
            return res.status(401).json({
                message: '아이디 또는 비밀번호가 올바르지 않습니다.'
            });
        }

        const user = users[0];
        const passwordMatches = await bcrypt.compare(
            password,
            user.password_hash
        );

        if (!passwordMatches) {
            return res.status(401).json({
                message: '아이디 또는 비밀번호가 올바르지 않습니다.'
            });
        }

        req.session.userId = user.id;
        req.session.username = user.username;

        req.session.save((error) => {
            if (error) {
                console.error('세션 저장 오류:', error.message);
                return res.status(500).json({
                    message: '로그인 상태 저장에 실패했습니다.'
                });
            }

            return res.json({
                message: `${user.username}님, 로그인에 성공했습니다.`
            });
        });
    } catch (error) {
        console.error('로그인 처리 오류:', error.message);

        return res.status(500).json({
            message: '로그인 중 오류가 발생했습니다.'
        });
    }
});

app.post('/api/logout', (req, res) => {
    req.session.destroy((error) => {
        if (error) {
            console.error('로그아웃 처리 오류:', error.message);
            return res.status(500).json({ message: '로그아웃하지 못했습니다.' });
        }
        res.clearCookie('connect.sid');
        return res.json({ message: '로그아웃했습니다.' });
    });
});

app.post('/api/signup', async (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
        return res.status(400).json({
            message: '아이디와 비밀번호를 입력해 주세요.'
        });
    }

    try {
        const passwordHash = await bcrypt.hash(password, 10);
        await db.execute(
            'INSERT INTO users (username, password_hash) VALUES (?, ?)',
            [username, passwordHash]
        );

        return res.json({
            message: '회원가입이 완료됐습니다.'
        });
    } catch (error) {
        if (error.code === 'ER_DUP_ENTRY') {
            return res.status(409).json({
                message: '이미 사용 중인 아이디입니다.'
            });
        }
        console.error('회원가입 처리 오류:', error.message);

        return res.status(500).json({
            message: '회원가입 중 오류가 발생했습니다.'
        });
    }
});
app.post('/api/subjects', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({
            message: '먼저 로그인해 주세요.'
        });
    }

    const { name, examDate } = req.body;
    const studyNeed = Number(req.body.studyNeed);
    const importance = Number(req.body.importance);
    if (
        !name ||
        !examDate ||
        !Number.isInteger(studyNeed) ||
        studyNeed < 0 ||
        studyNeed > 100 ||
        !Number.isInteger(importance) ||
        importance < 1 ||
        importance > 5
    ) {
        return res.status(400).json({
            message: '과목명, 시험 날짜, 필요도(0~100), 중요도(1~5)를 확인해 주세요.'
        });
    }

    let connection;
    try {
        connection = await db.getConnection();
        await connection.beginTransaction();
        await connection.execute(
            `INSERT INTO subjects
                (user_id, name, exam_date, study_need, importance)
             VALUES (?, ?, ?, ?, ?)`,
            [
                req.session.userId,
                name.trim(),
                examDate,
                studyNeed,
                importance
            ]
        );
        await markCurrentAndFutureSchedulesForReplan(connection, req.session.userId);
        await connection.commit();

        return res.status(201).json({
            message: '과목이 저장됐습니다. 남은 시간표를 다시 계산합니다.'
        });
    } catch (error) {
        if (connection) {
            await connection.rollback();
        }
        console.error('과목 저장 오류:', error.message);

        return res.status(500).json({
            message: '과목 저장 중 오류가 발생했습니다.'
        });
    } finally {
        if (connection) {
            connection.release();
        }
    }
});
app.post('/api/study-slots', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({
            message: '먼저 로그인해 주세요.'
        });
    }

    const { slots } = req.body;
    const validDays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

    if (!Array.isArray(slots) || slots.length === 0) {
        return res.status(400).json({
            message: '공부할 수 있는 시간을 하나 이상 선택해 주세요.'
        });
    }
    const parsedSlots = [];

    for (const slot of slots) {
        const match = /^([a-z]{3})_(\d{1,2})$/.exec(slot);

        if (!match) {
            return res.status(400).json({
                message: '시간표 선택 형식이 올바르지 않습니다.'
            });
        }

        const day = match[1];
        const hour = Number(match[2]);

        if (!validDays.includes(day) || hour < 9 || hour > 21) {
            return res.status(400).json({
                message: '요일 또는 시간이 올바르지 않습니다.'
            });
        }

        parsedSlots.push([day, hour]);
    }

    if (new Set(parsedSlots.map(([day, hour]) => `${day}_${hour}`)).size !== parsedSlots.length) {
        return res.status(400).json({
            message: '같은 시간 칸이 중복 선택됐습니다.'
        });
    }

    let subjectCount;
    try {
        const [[countRow]] = await db.execute(
            'SELECT COUNT(*) AS subjectCount FROM subjects WHERE user_id = ?',
            [req.session.userId]
        );
        subjectCount = Number(countRow.subjectCount);
    } catch (error) {
        console.error('과목 수 확인 오류:', error.message);
        return res.status(500).json({
            message: '과목 수를 확인하지 못했습니다.'
        });
    }

    if (subjectCount === 0) {
        return res.status(400).json({
            message: '먼저 과목을 하나 이상 등록해 주세요.'
        });
    }

    if (parsedSlots.length < subjectCount) {
        return res.status(400).json({
            message: `공부 가능 시간(${parsedSlots.length}시간)이 과목 수(${subjectCount}개)보다 적습니다.`
        });
    }
    let connection;

    try {
        connection = await db.getConnection();
        await connection.beginTransaction();
        const [savedSlots] = await connection.execute(
            `SELECT day_of_week, start_hour
             FROM study_slots
             WHERE user_id = ?`,
            [req.session.userId]
        );
        const slotKey = ([day, hour]) => `${day}_${Number(hour)}`;
        const savedSlotKeys = savedSlots.map((slot) =>
            slotKey([slot.day_of_week, slot.start_hour])
        ).sort();
        const submittedSlotKeys = parsedSlots.map(slotKey).sort();
        const slotsChanged = savedSlotKeys.length !== submittedSlotKeys.length ||
            savedSlotKeys.some((key, index) => key !== submittedSlotKeys[index]);

        if (slotsChanged) {
            await connection.execute(
                'DELETE FROM study_slots WHERE user_id = ?',
                [req.session.userId]
            );

            const rows = parsedSlots.map(([day, hour]) => [
                req.session.userId,
                day,
                hour
            ]);

            await connection.query(
                'INSERT INTO study_slots (user_id, day_of_week, start_hour) VALUES ?',
                [rows]
            );

            const currentWeekStart = getCurrentWeekDates(new Date())[0];
            await connection.execute(
                `UPDATE weekly_schedule_state
                 SET needs_replan = 1
                 WHERE user_id = ? AND week_start >= ?`,
                [req.session.userId, currentWeekStart]
            );
        }

        await connection.commit();

        return res.json({
            message: '주간 공부 가능 시간이 저장됐습니다.'
        });
    } catch (error) {
        if (connection) {
            await connection.rollback();
        }

        console.error('시간표 저장 오류:', error.message);

        return res.status(500).json({
            message: '시간표 저장 중 오류가 발생했습니다.'
        });
    } finally {
        if (connection) {
            connection.release();
        }
    }
});
app.get('/api/subjects', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({
            message: '먼저 로그인해 주세요.'
        });
    }

    try {
        const [subjects] = await db.execute(
            `SELECT id, name,
                    DATE_FORMAT(exam_date, '%Y-%m-%d') AS exam_date,
                    study_need, importance,
                    temporary_need_bonus, permanent_need_bonus
             FROM subjects
             WHERE user_id = ?
             ORDER BY exam_date`,
            [req.session.userId]
        );

        return res.json(subjects);
    } catch (error) {
        console.error('과목 조회 오류:', error.message);
        return res.status(500).json({
            message: '과목을 불러오지 못했습니다.'
        });
    }
});
app.delete('/api/subjects/:id', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({
            message: '먼저 로그인해 주세요.'
        });
    }

    const subjectId = Number(req.params.id);

    if (!Number.isInteger(subjectId)) {
        return res.status(400).json({
            message: '과목 번호가 올바르지 않습니다.'
        });
    }

    let connection;
    try {
        connection = await db.getConnection();
        await connection.beginTransaction();
        const [result] = await connection.execute(
            'DELETE FROM subjects WHERE id = ? AND user_id = ?',
            [subjectId, req.session.userId]
        );

        if (result.affectedRows === 0) {
            await connection.rollback();
            return res.status(404).json({
                message: '과목을 찾을 수 없습니다.'
            });
        }
        await markCurrentAndFutureSchedulesForReplan(connection, req.session.userId);
        await connection.commit();

        return res.json({
            message: '과목을 삭제했습니다. 남은 시간표를 다시 계산합니다.'
        });
    } catch (error) {
        if (connection) {
            await connection.rollback();
        }
        console.error('과목 삭제 오류:', error.message);
        return res.status(500).json({
            message: '과목을 삭제하지 못했습니다.'
        });
    } finally {
        if (connection) {
            connection.release();
        }
    }
});

app.get('/api/schedule/makeup-requests', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({ message: '먼저 로그인해 주세요.' });
    }

    try {
        const weekStart = getCurrentWeekDates(new Date())[0];
        const [requests] = await db.execute(
            `SELECT makeup_requests
             FROM weekly_schedule_state
             WHERE user_id = ? AND week_start = ?`,
            [req.session.userId, weekStart]
        );
        if (requests.length === 0 || requests[0].makeup_requests === null) {
            return res.json([]);
        }
        const savedRequests = typeof requests[0].makeup_requests === 'string'
            ? JSON.parse(requests[0].makeup_requests)
            : requests[0].makeup_requests;
        return res.json(Array.isArray(savedRequests) ? savedRequests : []);
    } catch (error) {
        console.error('이번 주 보충 요청 조회 오류:', error.message);
        return res.status(500).json({ message: '저장된 보충 시간을 불러오지 못했습니다.' });
    }
});

app.post('/api/schedule/replan', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({ message: '먼저 로그인해 주세요.' });
    }

    const requests = req.body.requests;
    if (!Array.isArray(requests)) {
        return res.status(400).json({ message: '보충 시간 입력 형식이 올바르지 않습니다.' });
    }

    const normalizedRequests = requests.map((request) => ({
        subjectId: Number(request.subjectId),
        hours: Number(request.hours)
    }));
    if (normalizedRequests.some(({ subjectId, hours }) =>
        !Number.isInteger(subjectId) || subjectId < 1 || !Number.isInteger(hours) || hours < 0
    )) {
        return res.status(400).json({ message: '과목과 보충 시간은 0 이상의 정수여야 합니다.' });
    }
    if (new Set(normalizedRequests.map(({ subjectId }) => subjectId)).size !== normalizedRequests.length) {
        return res.status(400).json({ message: '같은 과목을 중복 입력했습니다.' });
    }

    let subjects;
    let weeklySlots;
    try {
        [subjects] = await db.execute(
            `SELECT id, name,
                    DATE_FORMAT(exam_date, '%Y-%m-%d') AS exam_date,
                    study_need, importance,
                    temporary_need_bonus, permanent_need_bonus
             FROM subjects WHERE user_id = ? ORDER BY exam_date`,
            [req.session.userId]
        );
        [weeklySlots] = await db.execute(
            `SELECT day_of_week, start_hour FROM study_slots
             WHERE user_id = ?
             ORDER BY FIELD(day_of_week, 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'), start_hour`,
            [req.session.userId]
        );
    } catch (error) {
        console.error('시간표 재계산 자료 조회 오류:', error.message);
        return res.status(500).json({ message: '과목 또는 공부 가능 시간을 불러오지 못했습니다.' });
    }

    if (subjects.length === 0 || weeklySlots.length === 0) {
        return res.status(400).json({ message: '과목과 공부 가능 시간을 먼저 등록해 주세요.' });
    }
    if (normalizedRequests.some(({ subjectId }) => !subjects.some((subject) => Number(subject.id) === subjectId))) {
        return res.status(404).json({ message: '선택한 과목을 찾을 수 없습니다.' });
    }

    const context = getScheduleContext(subjects, weeklySlots);
    const allSchedulerSubjects = toSchedulerSubjects(subjects, { clearTemporaryBonus: true });
    let savedWeekState;
    try {
        savedWeekState = await getWeeklyScheduleState(
            req.session.userId,
            context.weekDates[0]
        );
    } catch (error) {
        console.error('주간 시간표 상태 조회 오류:', error.message);
        return res.status(500).json({ message: '시간표 상태를 확인하지 못했습니다.' });
    }
    let schedulerSubjects = allSchedulerSubjects.filter((subject) => subject.examDate > context.today);
    if (schedulerSubjects.length === 0) {
        return res.status(400).json({ message: '시험일이 오늘이거나 지난 과목은 보충 입력할 수 없습니다.' });
    }
    if (normalizedRequests.some(({ subjectId }) =>
        !schedulerSubjects.some((subject) => subject.id === subjectId)
    )) {
        return res.status(400).json({ message: '시험일이 오늘이거나 지난 과목은 보충 입력할 수 없습니다.' });
    }
    const activeRequests = normalizedRequests.filter((request) => request.hours > 0);

    try {
        const today = context.today;
        const savedSchedule = await getWeekScheduleSnapshot(req.session.userId, context);
        const protectedSundaySchedule = getProtectedSundaySchedule(
            savedSchedule,
            subjects,
            context
        );
        const protectedSundayKeys = new Set(protectedSundaySchedule.map((item) =>
            `${item.studyDate}_${item.startHour}`
        ));
        const replanSlots = context.futureSlots.filter((slot) =>
            !protectedSundayKeys.has(`${slot.studyDate}_${slot.startHour}`)
        );
        const slotCount = replanSlots.length;
        const fixedSchedule = [
            ...getFixedSchedule(savedSchedule, context),
            ...protectedSundaySchedule
        ];
        let generationType = savedWeekState?.generationType;
        let allocationSlotCount = savedWeekState?.allocationSlotCount;
        if (!savedWeekState) {
            const [existingSchedules] = await db.execute(
                'SELECT 1 FROM scheduled_study_slots WHERE user_id = ? LIMIT 1',
                [req.session.userId]
            );
            generationType = existingSchedules.length === 0 ? 'initial' : 'regular';
            allocationSlotCount = generationType === 'initial'
                ? context.futureSlots.length
                : context.availableSlots.length;
        } else if (savedWeekState.needsReplan) {
            allocationSlotCount = generationType === 'initial'
                ? fixedSchedule.length + replanSlots.length
                : context.availableSlots.length;
        }
        const allocationContext = getReplanAllocationContext(
            allocationSlotCount,
            replanSlots,
            fixedSchedule,
            subjects,
            context.availableSlots,
            context.today
        );
        if (!savedWeekState || savedWeekState.needsReplan) {
            allocationSlotCount = allocationContext.allocationSlotCount;
        }
        const allocationFixedSchedule = allocationContext.fixedSchedule;
        const deadlineSlots = [...replanSlots, ...allocationFixedSchedule];
        const baseline = scheduler.distributeFutureSlots(
            schedulerSubjects,
            slotCount,
            context.priorityDate,
            allocationFixedSchedule,
            allocationSlotCount,
            deadlineSlots
        );
        const goals = new Map(activeRequests.map((request) => {
            const current = baseline.find((subject) => subject.id === request.subjectId);
            return [request.subjectId, current.allocatedSlots + request.hours];
        }));
        const totalGoal = [...goals.values()].reduce((sum, value) => sum + value, 0);
        if (totalGoal > slotCount) {
            throw new Error('앞으로 남은 공부 시간에 입력한 보충 시간을 모두 배정할 수 없습니다.');
        }

        // 한 과목의 필요도를 높이면 다른 선택 과목의 배정도 달라질 수 있어,
        // 요청한 모든 과목이 목표 시간을 받을 때까지 순서대로 다시 계산합니다.
        let attempts = 0;
        while (attempts < 1000) {
            const allocations = scheduler.distributeFutureSlots(
                schedulerSubjects,
                slotCount,
                context.priorityDate,
                allocationFixedSchedule,
                allocationSlotCount,
                deadlineSlots
            );
            const pending = activeRequests.filter((request) => {
                const allocated = allocations.find((subject) => subject.id === request.subjectId).allocatedSlots;
                return allocated < goals.get(request.subjectId);
            });
            if (pending.length === 0) break;

            for (const request of pending) {
                const current = scheduler.distributeFutureSlots(
                    schedulerSubjects,
                    slotCount,
                    context.priorityDate,
                    allocationFixedSchedule,
                    allocationSlotCount,
                    deadlineSlots
                )
                    .find((subject) => subject.id === request.subjectId);
                const needed = goals.get(request.subjectId) - current.allocatedSlots;
                const result = scheduler.findTemporaryNeedBonus(
                    schedulerSubjects,
                    slotCount,
                    context.priorityDate,
                    request.subjectId,
                    needed,
                    allocationFixedSchedule,
                    allocationSlotCount,
                    deadlineSlots
                );
                schedulerSubjects = result.subjects;
                attempts++;
                if (attempts >= 1000) break;
            }
        }

        const finalAllocations = scheduler.distributeFutureSlots(
            schedulerSubjects,
            slotCount,
            context.priorityDate,
            allocationFixedSchedule,
            allocationSlotCount,
            deadlineSlots
        );
        if (activeRequests.some((request) =>
            finalAllocations.find((subject) => subject.id === request.subjectId).allocatedSlots < goals.get(request.subjectId)
        )) {
            throw new Error('입력한 보충 시간을 모두 반영할 우선순위를 계산하지 못했습니다. 과목을 나누어 시간표를 조정해 주세요.');
        }

        const changes = activeRequests.map((request) => {
            const current = schedulerSubjects.find((subject) => subject.id === request.subjectId);
            return {
                subjectName: current.name,
                hours: request.hours,
                temporaryNeedBonus: current.temporaryNeedBonus
            };
        });

        // 실제 시간표 배치까지 가능한지 확인한 뒤에만 임시 필요도를 저장합니다.
        const futureSchedule = slotCount > 0
            ? scheduler.makeSchedule(
                schedulerSubjects,
                replanSlots,
                today,
                allocationFixedSchedule,
                context.priorityDate,
                allocationSlotCount,
                context.recurringSlots
            ).schedule
            : [];

        const pendingBonusRows = baseline
            .map((subject) => {
                const updated = finalAllocations.find((item) => item.id === subject.id);
                const lostHours = Math.max(0, subject.allocatedSlots - updated.allocatedSlots);
                return lostHours > 0
                    ? [req.session.userId, subject.id, context.weekDates[0], lostHours * 7]
                    : null;
            })
            .filter(Boolean);

        const connection = await db.getConnection();
        try {
            await connection.beginTransaction();
            for (const subject of allSchedulerSubjects) {
                const activeSubject = schedulerSubjects.find((item) => item.id === subject.id);
                await connection.execute(
                    `UPDATE subjects SET temporary_need_bonus = ?
                     WHERE id = ? AND user_id = ?`,
                    [activeSubject?.temporaryNeedBonus ?? 0, subject.id, req.session.userId]
                );
            }
            await connection.execute(
                `DELETE FROM pending_permanent_bonuses
                 WHERE user_id = ? AND source_week_start = ?`,
                [req.session.userId, context.weekDates[0]]
            );
            if (pendingBonusRows.length > 0) {
                await connection.query(
                    `INSERT INTO pending_permanent_bonuses
                        (user_id, subject_id, source_week_start, bonus_amount)
                     VALUES ?`,
                    [pendingBonusRows]
                );
            }
            await replaceFutureSchedule(
                connection,
                req.session.userId,
                context.today,
                context.currentHour,
                [...protectedSundaySchedule, ...futureSchedule]
            );
            await saveWeeklyScheduleState(
                connection,
                req.session.userId,
                context.weekDates[0],
                generationType,
                allocationSlotCount,
                fixedSchedule.length + futureSchedule.length,
                activeRequests.map((request) => ({
                    subject_id: request.subjectId,
                    requested_hours: request.hours
                }))
            );
            await connection.commit();
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }

        return res.json({ message: '시간표를 다시 계산했습니다.', changes });
    } catch (error) {
        console.error('시간표 재계산 오류:', error.message);
        return res.status(400).json({ message: error.message || '시간표를 다시 계산하지 못했습니다.' });
    }
});

app.get('/api/study-slots', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({
            message: '먼저 로그인해 주세요.'
        });
    }

    try {
        const [slots] = await db.execute(
            `SELECT day_of_week, start_hour
             FROM study_slots
             WHERE user_id = ?
             ORDER BY FIELD(day_of_week, 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'),
                      start_hour`,
            [req.session.userId]
        );

        return res.json(slots);
    } catch (error) {
        console.error('공부 가능 시간 조회 오류:', error.message);
        return res.status(500).json({
            message: '공부 가능 시간을 불러오지 못했습니다.'
        });
    }
});
app.get('/api/schedule', async (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({ message: '먼저 로그인해 주세요.' });
    }

    try {
        let [subjects] = await db.execute(
            `SELECT id, name,
                    DATE_FORMAT(exam_date, '%Y-%m-%d') AS exam_date,
                    study_need, importance,
                    temporary_need_bonus, permanent_need_bonus
             FROM subjects
             WHERE user_id = ?
             ORDER BY exam_date`,
            [req.session.userId]
        );

        const [weeklySlots] = await db.execute(
            `SELECT day_of_week, start_hour
             FROM study_slots
             WHERE user_id = ?
             ORDER BY FIELD(day_of_week, 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'),
                      start_hour`,
            [req.session.userId]
        );
        if (subjects.length === 0) {
            return res.status(400).json({ message: '먼저 과목을 하나 이상 등록해 주세요.' });
        }
        if (weeklySlots.length === 0) {
            return res.status(400).json({ message: '공부할 수 있는 시간을 하나 이상 선택해 주세요.' });
        }

        const context = getScheduleContext(subjects, weeklySlots);
        let savedSchedule = await getWeekScheduleSnapshot(req.session.userId, context);
        let weekState = await getWeeklyScheduleState(req.session.userId, context.weekDates[0]);
        const missingPastSlots = getMissingPastSlots(
            context.availableSlots,
            savedSchedule,
            subjects,
            context
        );
        const savedScheduleWasLost = weekState &&
            weekState.scheduledSlotCount > 0 &&
            savedSchedule.length === 0;
        const savedScheduleHasStaleFutureAssignments = hasStaleFutureAssignments(
            savedSchedule,
            subjects,
            context
        );
        const savedScheduleHasOrphanedPastUnderallocation = weekState &&
            hasOrphanedPastAssignmentsUnderTarget(
                savedSchedule,
                subjects,
                weekState.allocationSlotCount,
                context
            );

        // 저장된 주간 시간표는 날짜가 지나도 그대로 유지합니다.
        // 과거의 빈 칸은 새 주간 시간표를 처음 만들 때만 보완하며,
        // 기존 상태와 저장 행이 모두 있는 주차는 날짜가 지나도 다시 계산하지 않습니다.
        // 상태에는 배정이 있다고 기록됐지만 저장 행이 전부 없는 경우만 복구합니다.
        if (
            !weekState || weekState.needsReplan || savedScheduleWasLost ||
            savedScheduleHasStaleFutureAssignments ||
            savedScheduleHasOrphanedPastUnderallocation
        ) {
            const isLegacySnapshot = !weekState && savedSchedule.length > 0;
            let generationType = weekState?.generationType;
            let allocationSlotCount = weekState?.allocationSlotCount;
            let fixedSchedule = getFixedSchedule(savedSchedule, context);
            let slotsToGenerate;

            if (weekState) {
                // 입력 변경 후에도 지나간 배정은 고정하고 앞으로 가능한 칸만 다시 만듭니다.
                allocationSlotCount = generationType === 'initial'
                    ? fixedSchedule.length + context.futureSlots.length
                    : context.availableSlots.length;
                slotsToGenerate = generationType === 'regular'
                    ? [...missingPastSlots, ...context.futureSlots]
                    : context.futureSlots;
            } else if (isLegacySnapshot) {
                // 상태표를 도입하기 전에 저장된 시간표는 과거 배정을 보존하고 남은 칸을 보완합니다.
                const [earlierSchedules] = await db.execute(
                    `SELECT 1 FROM scheduled_study_slots
                     WHERE user_id = ? AND study_date < ? LIMIT 1`,
                    [req.session.userId, context.weekDates[0]]
                );
                generationType = earlierSchedules.length === 0 ? 'initial' : 'regular';
                allocationSlotCount = generationType === 'initial'
                    ? Math.max(fixedSchedule.length + context.futureSlots.length, savedSchedule.length)
                    : context.availableSlots.length;
                slotsToGenerate = generationType === 'regular'
                    ? [...missingPastSlots, ...context.futureSlots]
                    : context.futureSlots;
            } else {
                const [existingSchedules] = await db.execute(
                    'SELECT 1 FROM scheduled_study_slots WHERE user_id = ? LIMIT 1',
                    [req.session.userId]
                );
                generationType = existingSchedules.length === 0 ? 'initial' : 'regular';
                await applyPendingBonusesForNewWeek(req.session.userId, context.weekDates[0]);
                [subjects] = await db.execute(
                    `SELECT id, name,
                            DATE_FORMAT(exam_date, '%Y-%m-%d') AS exam_date,
                            study_need, importance,
                            temporary_need_bonus, permanent_need_bonus
                     FROM subjects WHERE user_id = ? ORDER BY exam_date`,
                    [req.session.userId]
                );
                savedSchedule = await getWeekScheduleSnapshot(req.session.userId, context);
                fixedSchedule = getFixedSchedule(savedSchedule, context);
                const isDemoFirstSchedule = generationType === 'initial' &&
                    demoFullWeekUsername &&
                    req.session.username === demoFullWeekUsername;
                slotsToGenerate = generationType === 'initial'
                    ? (isDemoFirstSchedule ? context.availableSlots : context.futureSlots)
                    : context.availableSlots;
                allocationSlotCount = generationType === 'initial'
                    ? (isDemoFirstSchedule ? context.availableSlots.length : context.futureSlots.length)
                    : context.availableSlots.length;
            }

            const allocationContext = getReplanAllocationContext(
                allocationSlotCount,
                slotsToGenerate,
                fixedSchedule,
                subjects,
                context.availableSlots,
                context.today
            );
            allocationSlotCount = allocationContext.allocationSlotCount;

            const result = scheduler.makeSchedule(
                toSchedulerSubjects(subjects),
                slotsToGenerate,
                context.today,
                allocationContext.fixedSchedule,
                context.priorityDate,
                allocationSlotCount,
                context.recurringSlots
            );

            const connection = await db.getConnection();
            try {
                await connection.beginTransaction();
                await replaceFutureSchedule(
                    connection,
                    req.session.userId,
                    context.today,
                    context.currentHour,
                    result.schedule
                );
                await saveWeeklyScheduleState(
                    connection,
                    req.session.userId,
                    context.weekDates[0],
                    generationType,
                    allocationSlotCount,
                    fixedSchedule.length + result.schedule.length
                );
                await connection.commit();
            } catch (error) {
                await connection.rollback();
                throw error;
            } finally {
                connection.release();
            }

            savedSchedule = await getSavedWeekSchedule(req.session.userId, context.weekDates);
            const candidateDetailsBySlot = new Map(result.schedule.map((item) => [
                `${item.studyDate}_${item.startHour}`,
                item.candidates || []
            ]));
            const visibleAllocations = includeScheduledSubjectsInAllocations(
                result.allocations,
                subjects,
                savedSchedule,
                context.today
            );
            return res.json({
                weekDates: context.weekDates,
                allocationSlotCount,
                scheduledSlotCount: savedSchedule.length,
                allocations: visibleAllocations,
                schedule: savedSchedule.map((item) => ({
                    ...item,
                    candidates: candidateDetailsBySlot.get(`${item.studyDate}_${item.startHour}`) || []
                }))
            });
        }

        const schedulerSubjects = toSchedulerSubjects(subjects)
            .filter((subject) => subject.examDate > context.today);
        const allocations = schedulerSubjects.length === 0
            ? []
            : scheduler.distributeDeadlineSlots(
                schedulerSubjects,
                weekState.allocationSlotCount,
                context.priorityDate,
                context.availableSlots,
                savedSchedule
            );
        const assignedCounts = new Map(allocations.map((subject) => [subject.id, 0]));
        for (const item of savedSchedule) {
            if (assignedCounts.has(item.subjectId)) {
                assignedCounts.set(item.subjectId, assignedCounts.get(item.subjectId) + 1);
            }
        }
        const savedAllocations = allocations.map((subject) => ({
            ...subject,
            weeklyTargetSlots: subject.allocatedSlots,
            allocatedSlots: assignedCounts.get(subject.id)
        }));
        const visibleAllocations = includeScheduledSubjectsInAllocations(
            savedAllocations,
            subjects,
            savedSchedule,
            context.today
        );
        return res.json({
            weekDates: context.weekDates,
            allocationSlotCount: weekState.allocationSlotCount,
            scheduledSlotCount: savedSchedule.length,
            allocations: visibleAllocations,
            schedule: savedSchedule.map((item) => ({ ...item, candidates: [] }))
        });
    } catch (error) {
        console.error('시간표 생성 오류:', error.message);
        return res.status(400).json({ message: error.message || '시간표를 만들지 못했습니다.' });
    }
});
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'sign_up.html'));
});
app.listen(PORT,'0.0.0.0', () => {
    console.log(`서버 실행 중: http://localhost:${PORT}`);
});


