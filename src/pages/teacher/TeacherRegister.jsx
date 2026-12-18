import { useState, useEffect, useRef } from 'react'
import { useAuth } from '../../hooks/useAuth'
import { supabase } from '../../lib/supabase'
import MedicalBadge from '../../components/MedicalBadge'
import { fmtDate } from '../../lib/dates'
import { logAction } from '../../lib/audit'
import { loadGroupStudents, loadPunjabiTeacherResolver, loadExtraClassEnrollments } from '../../lib/classRoster'
import { CLASS_META, loadClassTypes } from '../../lib/classTypes'
import { todayISO } from '../../lib/teacherAttendanceReport'
import { withRetry } from '../../lib/retry'

const AVATARS = ['#6366f1','#ec4899','#f59e0b','#10b981','#3b82f6','#8b5cf6','#ef4444','#14b8a6']
const color = (i) => AVATARS[i % AVATARS.length]


// e.g. "13-11" - when a transfer/removal request was sent
function fmtShortDate(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function calcAge(dob) {
  if (!dob) return null
  const d = new Date(dob), now = new Date()
  let a = now.getFullYear() - d.getFullYear()
  if (now.getMonth() < d.getMonth() || (now.getMonth() === d.getMonth() && now.getDate() < d.getDate())) a--
  return a
}

export default function TeacherRegister() {
  const { profile }               = useAuth()
  const [myGroups, setMyGroups]   = useState([])
  const [allGroups, setAllGroups] = useState([])
  const [selectedGroupId, setSelectedGroupId] = useState(null)
  const [groupName, setGroupName] = useState(null)
  const [students, setStudents]   = useState([])
  const [attendance, setAttendance] = useState({})
  const [syncedFrom, setSyncedFrom] = useState({})  // studentId -> class_type, when their status here was auto-filled from an extra class
  const [notes, setNotes]         = useState({})
  const [date, setDate]           = useState(todayISO())
  const [loading, setLoading]     = useState(true)
  const [groupsLoading, setGroupsLoading] = useState(true)
  const [sessionId, setSessionId] = useState(null)
  const [submittedAt, setSubmittedAt] = useState(null)
  const [submitBusy, setSubmitBusy] = useState(false)
  const [now, setNow] = useState(new Date())
  const [saveState, setSaveState] = useState('idle')
  const [history, setHistory]     = useState(false)
  const [historyData, setHistoryData] = useState([])
  const [transferOpen, setTransferOpen] = useState({})
  const [transferBusy, setTransferBusy] = useState(null)
  const [removeOpen, setRemoveOpen]     = useState({})
  const [removeBusy, setRemoveBusy]     = useState(null)
  const [moreOpen, setMoreOpen]         = useState({})     // studentId -> true when the row's ⋯ menu (Transfer/Remove) is open
  const [bulkBusy, setBulkBusy]         = useState(false)
  // Transfer/removal requests waiting for an admin, for students in this
  // group: studentId -> { request_type, to_group_name, requested_by, requested_at }.
  // Shown as a label and hides the Transfer/Remove buttons so nobody sends a
  // repeat (14-11-2026; the database also allows only one waiting request).
  const [pendingReqs, setPendingReqs]   = useState({})
  const latestPendingReq = useRef(null)
  const [classTypesMeta, setClassTypesMeta] = useState(CLASS_META)
  const [resolvePunjabiTeacher, setResolvePunjabiTeacher] = useState(() => () => null)
  const [extraClasses, setExtraClasses] = useState({})  // studentId -> [{ class_type, groupName }]
  const [mainMarks, setMainMarks] = useState({})  // extra-class registers only: studentId -> { group, status } from their main group
  const [search, setSearch]       = useState('')
  const savingRef    = useRef(null)
  const creatingRef  = useRef(null)   // { key, promise } while a register is being created
  const notesRef     = useRef({})
  // Per child: a number that goes up on every tap, so a slow/retried save
  // can tell a newer tap has replaced it (and must not undo or overwrite it)
  const markSeqRef   = useRef({})
  const selectedGroupRef = useRef(null)
  // Latest group/date asked for. A slow answer for a group or date the
  // teacher has already switched away from must be ignored - otherwise the
  // screen could keep the previous group's register while showing this
  // group's students, and marks would be saved into the wrong register.
  const latestSessionReq  = useRef(null)
  const latestStudentsReq = useRef(null)

  useEffect(() => { notesRef.current = notes }, [notes])
  useEffect(() => { selectedGroupRef.current = selectedGroupId }, [selectedGroupId])
  useEffect(() => { if (profile?.id) loadMyGroups() }, [profile?.id])   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { loadAllGroups() }, [])
  useEffect(() => { loadClassTypes().then(extra => setClassTypesMeta({ ...CLASS_META, ...extra })) }, [])
  useEffect(() => { loadPunjabiTeacherResolver().then(fn => setResolvePunjabiTeacher(() => fn)) }, [])
  useEffect(() => { loadExtraClassEnrollments().then(setExtraClasses) }, [])
  useEffect(() => { if (selectedGroupId) loadStudents() }, [selectedGroupId])   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (selectedGroupId) loadPendingRequests() }, [selectedGroupId])   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (selectedGroupId) loadSession()  }, [selectedGroupId, date])   // eslint-disable-line react-hooks/exhaustive-deps
  // Re-evaluates the 9:30pm cutoff live, without needing a page refresh right
  // at the boundary - a 30s tick is frequent enough for this, no need for
  // anything faster.
  useEffect(() => { const t = setInterval(() => setNow(new Date()), 30000); return () => clearInterval(t) }, [])

  const isToday    = date === todayISO()
  // Teachers can keep marking and re-submitting right up to 9:30pm; after
  // that the register locks for the day regardless of submission status -
  // see add-register-submit-and-cutoff.sql for the matching server-side
  // auto-submit at the same time, so a register nobody explicitly submitted
  // still gets finalized rather than left in limbo.
  const pastCutoffToday = isToday && (now.getHours() > 21 || (now.getHours() === 21 && now.getMinutes() >= 30))
  const isReadOnly = date < todayISO() || pastCutoffToday
  const dayOfWeek  = new Date(date + 'T12:00:00').getDay()
  const selectedGroup = myGroups.find(g => g.id === selectedGroupId)
  // Falls back to Punjabi's own schedule if the group's class type hasn't
  // loaded yet, or isn't one of the admin-managed extra types - each class
  // type now carries its own days rather than every group being assumed to
  // run Fri/Sat (Gatka runs Sundays, Kirtan Wednesdays, and so on).
  const classMeta  = classTypesMeta[selectedGroup?.class_type || 'punjabi'] || CLASS_META.punjabi
  const isClassDay = classMeta.days.includes(dayOfWeek)
  // Transfer moves a student's PRIMARY Punjabi group (students.group_id),
  // and Remove archives their entire record system-wide, not just this one
  // class - neither makes sense from an extra class (Gatka/Kirtan/etc)
  // roster, so both are Punjabi-group-only actions here. Un-enrolling a
  // student from just an extra class stays an admin/registrar action via
  // the Classes tab.
  const isPunjabiGroup = !selectedGroup?.class_type || selectedGroup.class_type === 'punjabi'

  // Extra-class registers: show who their main group's teacher marked present
  // today, refreshed as both registers are taken at the same time
  useEffect(() => {
    if (!selectedGroupId || isPunjabiGroup) { setMainMarks({}); return }
    let cancelled = false
    async function loadMainMarks() {
      const { data, error } = await supabase.rpc('get_main_group_marks', { p_group_id: selectedGroupId, p_date: date })
      if (cancelled) return  // group/date changed while loading - ignore the old answer
      if (error) { setMainMarks({}); return }
      setMainMarks(Object.fromEntries((data || []).map(r => [r.student_id, { group: r.main_group_name, status: r.status }])))
    }
    loadMainMarks()
    const t = setInterval(loadMainMarks, 60000)
    return () => { cancelled = true; clearInterval(t) }
  }, [selectedGroupId, date, isPunjabiGroup])

  async function loadAllGroups() {
    const { data } = await supabase.from('groups').select('id, name').eq('active', true).order('name')
    setAllGroups(data || [])
  }

  async function loadMyGroups() {
    try {
      // Query both assignment methods and merge, same as TeacherStudents.jsx -
      // a teacher can be a primary teacher (groups.teacher_id) on one group
      // and a co-teacher (teacher_groups) on another; checking only one left
      // the other group invisible here.
      const [{ data: tg }, { data: primaryGroups }] = await Promise.all([
        supabase.from('teacher_groups').select('group_id, groups(id, name, class_type)').eq('teacher_id', profile.id),
        supabase.from('groups').select('id, name, class_type').eq('teacher_id', profile.id),
      ])
      const grpMap = new Map()
      ;(tg || []).forEach(r => { if (r.groups) grpMap.set(r.groups.id, r.groups) })
      ;(primaryGroups || []).forEach(g => { if (!grpMap.has(g.id)) grpMap.set(g.id, g) })
      let grps = [...grpMap.values()].sort((a, b) => a.name.localeCompare(b.name))

      if (grps.length === 0 && profile.group_id) {
        const { data: g } = await supabase.from('groups').select('id, name, class_type').eq('id', profile.group_id).single()
        if (g) grps = [g]
      }

      setMyGroups(grps)
      if (grps.length > 0) {
        // profile.group_id is a legacy single-group field that isn't kept in
        // sync once a teacher has real assignments via teacher_groups/groups -
        // it can point at a group the teacher no longer teaches. Always
        // default the same predictable way instead of trusting that field
        // (matches TeacherStudents.jsx); the teacher can still switch groups
        // explicitly using the selector below if this isn't the one they want.
        // Keep the group the teacher already has open if they still teach it
        // (a reload must never silently switch them to another register)
        const defaultGrp = grps.find(g => g.id === selectedGroupRef.current) || grps[0]
        setSelectedGroupId(defaultGrp.id)
        setGroupName(defaultGrp.name)
      } else {
        setMyGroups([])
      }
    } catch (err) {
      console.error('loadMyGroups error:', err)
    } finally {
      setGroupsLoading(false)
      setLoading(false)
    }
  }

  function selectGroup(groupId) {
    const grp = myGroups.find(g => g.id === groupId)
    setSelectedGroupId(groupId)
    setGroupName(grp?.name || null)
    setAttendance({})
    setSyncedFrom({})
    setNotes({})
    setSessionId(null)
    setSubmittedAt(null)
    setTransferOpen({})
    setRemoveOpen({})
    setPendingReqs({})
    setSaveState('idle')
    setHistory(false)
    setHistoryData([])
    setSearch('')
  }

  async function loadStudents() {
    const req = selectedGroupId
    latestStudentsReq.current = req
    setLoading(true)
    try {
      const grp = myGroups.find(g => g.id === selectedGroupId)
      const data = await loadGroupStudents(
        selectedGroupId, grp?.class_type,
        'id, first_name, middle_name, last_name, date_of_birth, medical_notes, groups(id, name, teacher_id)'
      )
      if (latestStudentsReq.current !== req) return  // group changed while loading
      setStudents(data.slice().sort((a, b) =>
        (a.first_name || '').localeCompare(b.first_name || '') ||
        (a.last_name  || '').localeCompare(b.last_name  || '')
      ))
    } catch (err) {
      console.error('loadStudents error:', err)
      if (latestStudentsReq.current === req) setStudents([])
    } finally {
      if (latestStudentsReq.current === req) setLoading(false)
    }
  }

  async function loadPendingRequests() {
    const req = selectedGroupId
    latestPendingReq.current = req
    const { data, error } = await supabase.rpc('pending_student_requests', { p_group_id: selectedGroupId })
    if (latestPendingReq.current !== req) return  // group changed while loading
    if (error) { console.error('loadPendingRequests error:', error); return }
    setPendingReqs(Object.fromEntries((data || []).map(r => [r.student_id, r])))
  }

  // A second request for a student who already has one waiting is refused by
  // the database (unique index) - explain that instead of a raw error
  function alreadyWaiting(err, fullName) {
    if (err?.code !== '23505') return false
    alert(`A transfer or removal request for ${fullName} is already waiting for an admin to review.`)
    loadPendingRequests()
    return true
  }

  async function loadSession() {
    if (!selectedGroupId) return
    const req = `${selectedGroupId}|${date}`
    latestSessionReq.current = req
    const { data } = await supabase
      .from('attendance_sessions')
      .select('id, submitted_at, records:attendance_records(student_id, status, notes, synced_from_class_type)')
      .eq('group_id', selectedGroupId)
      .eq('session_date', date)
      .maybeSingle()
    if (latestSessionReq.current !== req) return  // group/date changed while loading
    if (data) {
      setSessionId(data.id)
      setSubmittedAt(data.submitted_at)
      const attMap = {}, noteMap = {}, syncMap = {}
      ;(data.records || []).forEach(r => {
        attMap[r.student_id]  = r.status
        noteMap[r.student_id] = r.notes || ''
        if (r.synced_from_class_type) syncMap[r.student_id] = r.synced_from_class_type
      })
      setAttendance(attMap)
      setNotes(noteMap)
      setSyncedFrom(syncMap)
    } else {
      setSessionId(null)
      setSubmittedAt(null)
      setAttendance({})
      setNotes({})
      setSyncedFrom({})
    }
    setSaveState('idle')
  }

  async function submitRegister() {
    // Unmarked children are auto-marked Absent at 9:30pm - make sure that's
    // what the teacher means before submitting (Batch C, 27-11-2026)
    const unmarked = students.filter(st => !attendance[st.id]).length
    if (unmarked > 0 && !confirm(
      `${unmarked} ${unmarked === 1 ? 'child is' : 'children are'} unmarked. ` +
      `They'll be marked Absent at 9:30pm.\n\nSubmit anyway?`)) return
    const sid = sessionId || await ensureSession()
    if (!sid) return
    setSubmitBusy(true)
    try {
      const ts = new Date().toISOString()
      const { error } = await supabase.from('attendance_sessions').update({ submitted_at: ts }).eq('id', sid)
      if (error) throw error
      setSubmittedAt(ts)
      logAction(profile, 'Submitted register', `${groupName || selectedGroupId} (${date})`).catch(() => {})
    } catch (err) {
      alert('Could not submit: ' + err.message)
    } finally {
      setSubmitBusy(false)
    }
  }

  // Creates today's register the first time a child is marked. Taps that
  // arrive while it's still being created WAIT for the same request instead
  // of giving up - previously the second quick tap returned null, the child
  // showed as marked on screen but was never saved, and the 21:30 job then
  // marked them Absent (health check 27-11-2026). Keyed by group+date so a
  // request for another group/date is never reused.
  async function ensureSession() {
    if (sessionId) return sessionId
    const key = `${selectedGroupId}|${date}`
    if (creatingRef.current?.key === key) return creatingRef.current.promise
    const groupId = selectedGroupId, sessionDate = date
    const promise = (async () => {
      // Retried when the server is busy; if an earlier try actually got
      // through, the retry gets "already exists" and we use that register
      const { data, error } = await withRetry(() => supabase
        .from('attendance_sessions')
        .insert({ group_id: groupId, session_date: sessionDate, teacher_id: profile.id })
        .select('id').single())
      if (!error) return data.id
      // Another teacher of this group created it a moment ago - use theirs
      if (error.code === '23505') {
        const { data: existing, error: e2 } = await withRetry(() => supabase.from('attendance_sessions')
          .select('id').eq('group_id', groupId).eq('session_date', sessionDate).single())
        if (e2) throw e2
        return existing.id
      }
      throw error
    })()
    creatingRef.current = { key, promise }
    try {
      const id = await promise
      // Only remember it if the teacher is still on this group/date
      if (latestSessionReq.current === key) setSessionId(id)
      return id
    } finally {
      if (creatingRef.current?.promise === promise) creatingRef.current = null
    }
  }

  // A mark copied from an extra class (GCSE Punjabi, Gatka...) locks the row
  // only when it says they attended there; a copied Absent/Holiday can still
  // be changed here if they turn up - see extra-class-sync-attended-anywhere.sql
  function isLockedFromExtraClass(studentId) {
    return isPunjabiGroup && !!syncedFrom[studentId] && ['present', 'late'].includes(attendance[studentId])
  }

  async function mark(studentId, status) {
    if (isReadOnly) return
    if (isLockedFromExtraClass(studentId)) return  // locked - they attended their extra class
    const current   = attendance[studentId]
    const newStatus = current === status ? null : status
    const student     = students.find(s => s.id === studentId)
    const studentName = student ? [student.first_name, student.last_name].filter(Boolean).join(' ') : studentId

    setAttendance(prev => {
      const next = { ...prev }
      if (newStatus === null) delete next[studentId]
      else next[studentId] = newStatus
      return next
    })
    setSaveState('saving')
    clearTimeout(savingRef.current)
    const seq = (markSeqRef.current[studentId] || 0) + 1
    markSeqRef.current[studentId] = seq
    const stillLatest = () => markSeqRef.current[studentId] === seq
    const detail = `${studentName}: ${newStatus || 'cleared'} (${date})`
    try {
      // Saved through save_attendance_marks (supabase/fast-attendance-save.sql):
      // one quick permission check + the audit line in the same request,
      // retried if the server is busy - unless a newer tap on this child
      // has replaced it
      let sid = sessionId
      if (newStatus !== null) {
        sid = await ensureSession()
        if (!sid) throw new Error('the register could not be created')
      }
      if (sid) {
        const { error, superseded } = await withRetry(() => supabase.rpc('save_attendance_marks', {
          p_session_id:   sid,
          p_marks:        [{ student_id: studentId, status: newStatus, notes: newStatus === null ? null : (notesRef.current[studentId] || null) }],
          p_audit_action: 'Marked attendance',
          p_audit_detail: detail,
        }), { shouldContinue: stillLatest })
        if (superseded) return   // a newer tap on this child takes over
        if (error) throw error
      } else {
        // Clearing a child on a register that was never created - nothing to delete
        logAction(profile, 'Marked attendance', detail).catch(() => {})
      }
      if (!stillLatest()) return
      if (syncedFrom[studentId]) setSyncedFrom(prev => { const n = { ...prev }; delete n[studentId]; return n })
      setSaveState('saved')
      savingRef.current = setTimeout(() => setSaveState('idle'), 2000)
    } catch (err) {
      logAction(profile, 'Marked attendance', `${studentName}: ${err.message}`, false).catch(() => {})
      if (!stillLatest()) return   // a newer tap on this child is in charge of the screen now
      setSaveState('error')
      // Put the row back how it was, so the screen never shows a mark that
      // isn't actually saved
      setAttendance(prev => {
        const next = { ...prev }
        if (current) next[studentId] = current
        else delete next[studentId]
        return next
      })
      alert(`Not saved for ${studentName}: ${err.message}\n\nPlease tap again. If it keeps failing, check the wifi.`)
    }
  }

  // "Mark all unmarked Present": one tap for the usual case, then the teacher
  // only taps the exceptions. Saved as ONE request, so it's quick on poor
  // wifi; if it fails, every row goes back to unmarked and the teacher is
  // told - same rule as mark(): a tick on screen always means it's saved.
  // Skips rows locked from an extra class, and (on extra-class registers)
  // children already marked in their main group today.
  function bulkTargets() {
    return students.filter(st =>
      !attendance[st.id] &&
      !isLockedFromExtraClass(st.id) &&
      !(!isPunjabiGroup && ['present', 'late'].includes(mainMarks[st.id]?.status)))
  }

  async function markAllPresent() {
    if (isReadOnly || bulkBusy) return
    const targets = bulkTargets()
    if (!targets.length) return
    if (!confirm(`Mark ${targets.length} unmarked ${targets.length === 1 ? 'child' : 'children'} as Present?\n\nYou can then tap anyone who is Late, Absent or on Holiday.`)) return
    const ids = targets.map(st => st.id)
    // Each child gets a new tap number; if the teacher taps one of them while
    // this is still saving/retrying, that child is left to their own tap
    const seqs = {}
    ids.forEach(id => { seqs[id] = (markSeqRef.current[id] || 0) + 1; markSeqRef.current[id] = seqs[id] })
    const stillMine = () => ids.filter(id => markSeqRef.current[id] === seqs[id])
    setBulkBusy(true)
    setAttendance(prev => {
      const next = { ...prev }
      ids.forEach(id => { next[id] = 'present' })
      return next
    })
    setSaveState('saving')
    clearTimeout(savingRef.current)
    try {
      const sid = await ensureSession()
      if (!sid) throw new Error('the register could not be created')
      const { error } = await withRetry(() => {
        const mine = stillMine()
        if (!mine.length) return { data: null, error: null }   // every child re-tapped meanwhile
        return supabase.rpc('save_attendance_marks', {
          p_session_id:   sid,
          p_marks:        mine.map(id => ({ student_id: id, status: 'present', notes: notesRef.current[id] || null })),
          p_audit_action: 'Marked all unmarked present',
          p_audit_detail: `${groupName || selectedGroupId}: ${mine.length} students (${date})`,
        })
      })
      if (error) throw error
      setSaveState('saved')
      savingRef.current = setTimeout(() => setSaveState('idle'), 2000)
    } catch (err) {
      logAction(profile, 'Marked all unmarked present', `${groupName || selectedGroupId}: ${err.message}`, false).catch(() => {})
      setSaveState('error')
      const mine = new Set(stillMine())
      setAttendance(prev => {
        const next = { ...prev }
        ids.forEach(id => { if (mine.has(id) && next[id] === 'present') delete next[id] })
        return next
      })
      alert(`Not saved: ${err.message}\n\nNobody was marked. Please try again. If it keeps failing, check the wifi.`)
    } finally {
      setBulkBusy(false)
    }
  }

  async function saveNote(studentId, text) {
    if (isReadOnly) return
    if (isLockedFromExtraClass(studentId)) return  // locked - this record belongs to their extra class
    const currentStatus = attendance[studentId]
    if (!currentStatus) return
    let sid
    try { sid = sessionId || await ensureSession() } catch (err) {
      alert('Note not saved: ' + err.message + '\n\nPlease try again.')
      return
    }
    if (!sid) return
    const { error } = await supabase.from('attendance_records').upsert({
      session_id:   sid,
      student_id:   studentId,
      group_id:     selectedGroupId,
      session_date: date,
      status:       currentStatus,
      notes:        text || null,
    }, { onConflict: 'session_id,student_id' })
    const student     = students.find(s => s.id === studentId)
    const studentName = student ? [student.first_name, student.last_name].filter(Boolean).join(' ') : studentId
    logAction(profile, 'Added attendance note', `${studentName}: ${text || '(cleared)'}`, !error).catch(() => {})
    if (error) alert(`Note for ${studentName} not saved: ${error.message}\n\nPlease try again.`)
  }

  function toggleTransfer(studentId) {
    setTransferOpen(prev => {
      const next = { ...prev }
      if (next[studentId] !== undefined) delete next[studentId]
      else next[studentId] = { reason: '', toGroupId: '' }
      return next
    })
  }

  async function submitTransfer(student) {
    const entry = transferOpen[student.id] || {}
    const reason = (entry.reason || '').trim()
    const toGroupId = entry.toGroupId || ''
    if (!reason) { alert('Please explain why this student needs to be transferred.'); return }
    if (!toGroupId) { alert('Please select which group this student should move to.'); return }
    setTransferBusy(student.id)
    const fullName = [student.first_name, student.middle_name, student.last_name].filter(Boolean).join(' ')
    try {
      const toGroupName = allGroups.find(g => g.id === toGroupId)?.name || null
      const { error } = await supabase.from('transfer_requests').insert({
        student_id: student.id, student_name: fullName,
        from_group_id: selectedGroupId, from_group_name: groupName || null,
        requested_to_group_id: toGroupId, requested_to_group_name: toGroupName,
        requested_by: profile.id, reason, status: 'pending', request_type: 'transfer',
      })
      if (error) throw error
      logAction(profile, 'Submitted transfer request', `${fullName} → ${toGroupName || 'unknown group'}`).catch(() => {})
      alert(`Transfer request submitted for ${fullName}.`)
      setTransferOpen(prev => { const n = { ...prev }; delete n[student.id]; return n })
      loadPendingRequests()
    } catch (err) {
      logAction(profile, 'Submitted transfer request', `${fullName}: ${err.message}`, false).catch(() => {})
      if (alreadyWaiting(err, fullName)) setTransferOpen(prev => { const n = { ...prev }; delete n[student.id]; return n })
      else alert('Error: ' + err.message)
    }
    finally { setTransferBusy(null) }
  }

  function toggleRemove(studentId) {
    setRemoveOpen(prev => {
      const next = { ...prev }
      if (next[studentId] !== undefined) delete next[studentId]
      else next[studentId] = ''
      return next
    })
  }

  async function submitRemoval(student) {
    const reason = removeOpen[student.id]?.trim()
    if (!reason) { alert('Please explain why this student is leaving.'); return }
    setRemoveBusy(student.id)
    const fullName = [student.first_name, student.middle_name, student.last_name].filter(Boolean).join(' ')
    try {
      const { error } = await supabase.from('transfer_requests').insert({
        student_id: student.id, student_name: fullName,
        from_group_id: selectedGroupId, from_group_name: groupName || null,
        requested_by: profile.id, reason, status: 'pending', request_type: 'removal',
      })
      if (error) throw error
      logAction(profile, 'Submitted removal request', fullName).catch(() => {})
      alert(`Removal request submitted for ${fullName}. Admin will review and approve.`)
      setRemoveOpen(prev => { const n = { ...prev }; delete n[student.id]; return n })
      loadPendingRequests()
    } catch (err) {
      logAction(profile, 'Submitted removal request', `${fullName}: ${err.message}`, false).catch(() => {})
      if (alreadyWaiting(err, fullName)) setRemoveOpen(prev => { const n = { ...prev }; delete n[student.id]; return n })
      else alert('Error: ' + err.message)
    }
    finally { setRemoveBusy(null) }
  }

  async function loadHistory() {
    setHistory(true)
    setHistoryData([])
    const { data } = await supabase
      .from('attendance_sessions')
      .select('id, session_date, records:attendance_records(student_id, status)')
      .eq('group_id', selectedGroupId)
      .order('session_date', { ascending: false })
      .limit(20)
    setHistoryData(data || [])
    logAction(profile, 'Viewed attendance history', groupName || selectedGroupId).catch(() => {})
  }

  if (groupsLoading) return <div className="spinner" />

  if (!selectedGroupId && myGroups.length === 0) return (
    <div className="card">
      <div className="alert alert-warning">You have not been assigned to a group yet. Please contact the admin.</div>
    </div>
  )

  // Matches name, age, or date of birth against one search box - tallies
  // below stay based on the full roster (marking status doesn't change
  // just because the view is filtered), only which rows are shown does.
  const q = search.trim().toLowerCase()
  const filteredStudents = !q ? students : students.filter(s => {
    const fullName = [s.first_name, s.middle_name, s.last_name].filter(Boolean).join(' ').toLowerCase()
    const age = calcAge(s.date_of_birth)
    const dob = s.date_of_birth ? fmtDate(s.date_of_birth).toLowerCase() : ''
    return fullName.includes(q) || (age !== null && String(age).includes(q)) || dob.includes(q)
  })

  const present = Object.values(attendance).filter(v => v === 'present').length
  const late    = Object.values(attendance).filter(v => v === 'late').length
  const absent  = Object.values(attendance).filter(v => v === 'absent').length
  const holiday = Object.values(attendance).filter(v => v === 'holiday').length
  const markedCount   = students.filter(st => attendance[st.id]).length
  const bulkCount     = !isReadOnly && !loading ? bulkTargets().length : 0

  const saveLabel = saveState === 'saving' ? '⏳ Saving…'
                  : saveState === 'saved'   ? '✓ Saved'
                  : saveState === 'error'   ? '⚠ Error'
                  : ''

  return (
    <>
      <div className="card">
        <div className="card-title">
          <span>Daily Register</span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {saveLabel && (
              <span style={{ fontSize: '.78rem', color: saveState === 'error' ? 'var(--danger)' : 'var(--success)', fontWeight: 600 }}>
                {saveLabel}
              </span>
            )}
            <input type="date" value={date} max={todayISO()} onChange={e => setDate(e.target.value)}
              style={{ width: 'auto', padding: '7px 10px', fontSize: '.85rem' }} />
            <button className="btn btn-outline btn-sm" onClick={loadHistory}>History</button>
          </div>
        </div>

        {/* Group selector — only shown when teacher has multiple groups */}
        {myGroups.length > 1 && (
          <div style={{ display: 'flex', gap: 8, marginBottom: 16, flexWrap: 'wrap' }}>
            {myGroups.map(g => (
              <button key={g.id} onClick={() => selectGroup(g.id)}
                style={{ padding: '8px 18px', borderRadius: 8, fontWeight: 600, fontSize: '.85rem',
                  cursor: 'pointer', transition: 'all .15s',
                  border: `2px solid ${selectedGroupId === g.id ? 'var(--primary)' : 'var(--border)'}`,
                  background: selectedGroupId === g.id ? 'var(--primary)' : 'white',
                  color: selectedGroupId === g.id ? 'white' : '#475569' }}>
                {g.name}
              </button>
            ))}
          </div>
        )}

        {isReadOnly && pastCutoffToday && (
          <div className="alert" style={{ background: '#f1f5f9', color: '#475569', borderColor: '#cbd5e1' }}>
            It's past 9:30pm, so today's register is now locked. Contact admin if something needs correcting.
          </div>
        )}

        {isReadOnly && !pastCutoffToday && (
          <div className="alert" style={{ background: '#f1f5f9', color: '#475569', borderColor: '#cbd5e1' }}>
            Past register — read only. Showing record for {new Date(date + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'long' })} {fmtDate(date)}.
          </div>
        )}

        {isToday && !isClassDay && (
          <div className="alert" style={{ background: '#fef3c7', borderColor: '#f59e0b', color: '#92400e' }}>
            No class scheduled today — {classMeta.label} runs on {classMeta.dayNames}.
          </div>
        )}

        {isToday && !isReadOnly && sessionId && (
          <div className="alert alert-success" style={{ display: 'flex', justifyContent: 'space-between',
            alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <span>
              {submittedAt ? (
                <>✓ Submitted at {new Date(submittedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })} — you can still make changes and re-submit until 9:30pm.</>
              ) : (
                <>Register in progress — changes save automatically. Submit once you're done marking everyone (you can still edit until 9:30pm).</>
              )}
            </span>
            <span style={{ fontSize: '.8rem', fontWeight: 700,
              color: markedCount < students.length ? '#b45309' : 'var(--success)' }}>
              {markedCount} of {students.length} marked
            </span>
            <button className="btn btn-sm" disabled={submitBusy}
              onClick={submitRegister}
              style={{ background: submittedAt ? 'white' : 'var(--success)',
                color: submittedAt ? 'var(--success)' : 'white',
                border: submittedAt ? '1.5px solid var(--success)' : 'none', fontWeight: 700 }}>
              {submitBusy ? 'Submitting…' : submittedAt ? 'Re-submit' : 'Submit Register'}
            </button>
          </div>
        )}

        <input type="text" value={search} onChange={e => setSearch(e.target.value)}
          placeholder="Search by name, age, or date of birth…"
          style={{ marginBottom: 14, width: '100%', boxSizing: 'border-box' }} />

        {bulkCount > 0 && (
          <button className="btn" disabled={bulkBusy} onClick={markAllPresent}
            style={{ width: '100%', minHeight: 44, marginBottom: 14, fontWeight: 700,
              background: 'var(--success)', color: 'white', border: 'none' }}>
            {bulkBusy ? 'Saving…' : `✓ Mark all ${bulkCount} unmarked as Present`}
          </button>
        )}

        <div style={{ display: 'flex', gap: 10, marginBottom: 16 }}>
          {[['present','#16a34a'], ['late','#d97706'], ['absent','#dc2626'], ['holiday','#0284c7']].map(([s,c]) => (
            <div key={s} style={{ flex: 1, background: '#f8fafc', borderRadius: 8, padding: '10px', textAlign: 'center' }}>
              <div style={{ fontSize: '1.4rem', fontWeight: 800, color: c }}>
                {s === 'present' ? present : s === 'late' ? late : s === 'absent' ? absent : holiday}
              </div>
              <div style={{ fontSize: '.7rem', color: 'var(--muted)', textTransform: 'capitalize' }}>{s}</div>
            </div>
          ))}
          <div style={{ flex: 1, background: '#f8fafc', borderRadius: 8, padding: '10px', textAlign: 'center' }}>
            <div style={{ fontSize: '1.4rem', fontWeight: 800, color: 'var(--primary)' }}>{students.length}</div>
            <div style={{ fontSize: '.7rem', color: 'var(--muted)' }}>Total</div>
          </div>
        </div>

        {loading ? <div className="spinner" /> : filteredStudents.length === 0 && students.length > 0 ? (
          <div className="empty-state"><div className="icon">🔍</div>No students match your search</div>
        ) : (
          <ul className="student-list">
            {filteredStudents.map((s, i) => {
              const fullName = [s.first_name, s.middle_name, s.last_name].filter(Boolean).join(' ')
              const status   = attendance[s.id]
              const age      = calcAge(s.date_of_birth)
              // Their status here may have come from an extra class (e.g. GCSE
              // Punjabi) they also attend - see extra-class-sync-attended-anywhere.sql.
              // Locked only when the copy says they attended there; a copied
              // Absent/Holiday stays editable in case they're in this class.
              const lockedFrom = isPunjabiGroup ? syncedFrom[s.id] : null
              const locked = isLockedFromExtraClass(s.id)
              const mainMark = !isPunjabiGroup ? mainMarks[s.id] : null
              const attendedMain = mainMark && ['present', 'late'].includes(mainMark.status)
              const pending = pendingReqs[s.id]
              return (
                <li key={s.id} className="student-row">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '9px 0', flexWrap: 'wrap' }}>

                    <div className="student-avatar" style={{ background: color(i), flexShrink: 0 }}>
                      {s.first_name?.[0] ?? '?'}{s.last_name?.[0] ?? '?'}
                    </div>

                    <div style={{ flex: '1 1 100px', minWidth: 80 }}>
                      <div className="student-name" style={{ fontSize: '.88rem' }}>{fullName}</div>
                      <div style={{ display: 'flex', gap: 4, alignItems: 'center', marginTop: 2, flexWrap: 'wrap' }}>
                        {age !== null && (
                          <span style={{ fontSize: '.68rem', fontWeight: 700, color: '#475569',
                            background: '#f1f5f9', borderRadius: 4, padding: '1px 5px', whiteSpace: 'nowrap' }}>
                            {age}y
                          </span>
                        )}
                        <MedicalBadge notes={s.medical_notes} studentName={fullName} />
                        {(extraClasses[s.id] || [])
                          .filter(ec => ec.class_type !== (selectedGroup?.class_type || 'punjabi'))
                          .map(ec => (
                            <span key={ec.class_type} title={`Also enrolled in ${ec.groupName}`}
                              style={{ fontSize: '.68rem', fontWeight: 700, color: '#7c3aed',
                                background: '#f3e8ff', border: '1px solid #e9d5ff', borderRadius: 10,
                                padding: '1px 7px', whiteSpace: 'nowrap' }}>
                              {classTypesMeta[ec.class_type]?.label || ec.groupName}
                            </span>
                          ))}
                      </div>
                      {/* Only relevant when marking an extra class - shows
                          which Punjabi group/teacher this student normally
                          belongs to, since that's a different group than
                          the one being marked here. */}
                      {!isPunjabiGroup && (
                        <div style={{ fontSize: '.7rem', color: '#64748b', marginTop: 2 }}>
                          Punjabi: {s.groups?.name || '—'}
                          {s.groups && ` · ${resolvePunjabiTeacher(s.groups) || 'No teacher assigned'}`}
                        </div>
                      )}
                      {lockedFrom && (locked ? (
                        <div style={{ fontSize: '.7rem', color: '#7c3aed', marginTop: 2, fontWeight: 600 }}
                          title={`Marked from their ${classTypesMeta[lockedFrom]?.label || lockedFrom} register - can't be changed here`}>
                          📌 {status === 'late' ? 'Late' : 'Present'} in {classTypesMeta[lockedFrom]?.label || lockedFrom}
                        </div>
                      ) : (
                        <div style={{ fontSize: '.7rem', color: '#7c3aed', marginTop: 2, fontWeight: 600 }}>
                          {status === 'holiday' ? 'Holiday' : 'Absent'} in {classTypesMeta[lockedFrom]?.label || lockedFrom} – mark them here if they're in this class
                        </div>
                      ))}
                      {attendedMain && (
                        <div style={{ fontSize: '.7rem', color: '#15803d', marginTop: 2, fontWeight: 700 }}
                          title="Marked by their main group's teacher today, so they weren't in this class">
                          ✓ {mainMark.status === 'late' ? 'Late' : 'Present'} in {mainMark.group} today
                        </div>
                      )}
                      {pending && (
                        <div style={{ fontSize: '.7rem', marginTop: 3, fontWeight: 700, display: 'inline-block',
                          color: pending.request_type === 'removal' ? '#991b1b' : '#3730a3',
                          background: pending.request_type === 'removal' ? '#fee2e2' : '#e0e7ff',
                          borderRadius: 6, padding: '2px 7px' }}
                          title="Waiting for an admin to approve or reject. Keep marking this student as normal until then.">
                          ⏳ {pending.request_type === 'removal'
                            ? 'Removal requested'
                            : `Transfer to ${pending.to_group_name || 'another group'} requested`}
                          {' · '}{fmtShortDate(pending.requested_at)} by {pending.requested_by}
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                      {[['present','Present'],['late','Late'],['absent','Absent'],['holiday','Holiday']].map(([st, lbl]) => (
                        <button key={st}
                          className={`att-btn att-${st}${status === st ? ' active' : ''}`}
                          style={{ padding: '8px 12px', minHeight: 44, minWidth: 44, fontSize: '.8rem', opacity: locked ? .6 : 1 }}
                          onClick={() => mark(s.id, st)}
                          disabled={isReadOnly || locked}>
                          {lbl}
                        </button>
                      ))}
                    </div>

                    <input
                      type="text"
                      value={notes[s.id] || ''}
                      placeholder="Notes"
                      disabled={isReadOnly || !status || locked}
                      style={{ flex: '0 1 110px', minWidth: 60, maxWidth: 110, fontSize: '.76rem',
                        padding: '5px 8px', borderRadius: 8, border: '1.5px solid var(--border)',
                        background: status && !locked ? 'white' : '#f8fafc', color: '#374151', outline: 'none' }}
                      onChange={e => setNotes(prev => ({ ...prev, [s.id]: e.target.value }))}
                      onBlur={e => saveNote(s.id, e.target.value)}
                    />

                    {/* Transfer/Remove sit behind ⋯ so they can't be hit by
                        mistake while marking (Batch C, 27-11-2026) */}
                    {!isReadOnly && isPunjabiGroup && !pending && (
                      <div style={{ display: 'flex', gap: 4, flexShrink: 0, alignItems: 'center' }}>
                        <button aria-label={`More options for ${fullName}`} aria-expanded={!!moreOpen[s.id]}
                          onClick={() => setMoreOpen(prev => ({ ...prev, [s.id]: !prev[s.id] }))}
                          style={{ minHeight: 44, minWidth: 44, fontSize: '1.1rem', borderRadius: 8,
                            border: '1px solid #cbd5e1', background: moreOpen[s.id] ? '#f1f5f9' : 'white',
                            color: '#475569', cursor: 'pointer', lineHeight: 1 }}>
                          ⋯
                        </button>
                        {(moreOpen[s.id] || transferOpen[s.id] !== undefined || removeOpen[s.id] !== undefined) && (<>
                        <button onClick={() => toggleTransfer(s.id)}
                          style={{ padding: '4px 10px', fontSize: '.76rem', borderRadius: 8,
                            border: '1px solid #94a3b8',
                            background: transferOpen[s.id] !== undefined ? '#e0e7ff' : 'white',
                            color: '#475569', cursor: 'pointer' }}>
                          Transfer
                        </button>
                        <button onClick={() => toggleRemove(s.id)}
                          style={{ padding: '4px 10px', fontSize: '.76rem', borderRadius: 8,
                            border: '1px solid #fca5a5',
                            background: removeOpen[s.id] !== undefined ? '#fee2e2' : 'white',
                            color: '#dc2626', cursor: 'pointer' }}>
                          Remove
                        </button>
                        </>)}
                      </div>
                    )}
                  </div>

                  {transferOpen[s.id] !== undefined && isPunjabiGroup && !pending && (
                    <div style={{ marginBottom: 10, padding: '12px', background: '#f8fafc', borderRadius: 8, border: '1px solid #e2e8f0' }}>
                      <div style={{ fontSize: '.78rem', fontWeight: 700, color: 'var(--muted)', marginBottom: 6 }}>
                        Transfer request — {[s.first_name, s.last_name].join(' ')}
                      </div>
                      <select value={transferOpen[s.id]?.toGroupId || ''}
                        onChange={e => setTransferOpen(prev => ({ ...prev, [s.id]: { ...prev[s.id], toGroupId: e.target.value } }))}
                        style={{ width: '100%', fontSize: '.83rem', marginBottom: 8, padding: '6px 8px', boxSizing: 'border-box' }}>
                        <option value="">Select destination group…</option>
                        {allGroups.filter(g => g.id !== selectedGroupId).map(g => (
                          <option key={g.id} value={g.id}>{g.name}</option>
                        ))}
                      </select>
                      <textarea value={transferOpen[s.id]?.reason || ''}
                        onChange={e => setTransferOpen(prev => ({ ...prev, [s.id]: { ...prev[s.id], reason: e.target.value } }))}
                        placeholder="Explain why this student needs to be moved to a different group…"
                        rows={2} style={{ width: '100%', fontSize: '.83rem', resize: 'vertical', marginBottom: 8, boxSizing: 'border-box' }} />
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button className="btn btn-primary btn-sm" disabled={transferBusy === s.id} onClick={() => submitTransfer(s)}>
                          {transferBusy === s.id ? 'Submitting…' : 'Submit Transfer Request'}
                        </button>
                        <button className="btn btn-outline btn-sm" onClick={() => toggleTransfer(s.id)}>Cancel</button>
                      </div>
                    </div>
                  )}

                  {removeOpen[s.id] !== undefined && isPunjabiGroup && !pending && (
                    <div style={{ marginBottom: 10, padding: '12px', background: '#fef2f2', borderRadius: 8, border: '1px solid #fecaca' }}>
                      <div style={{ fontSize: '.78rem', fontWeight: 700, color: '#991b1b', marginBottom: 6 }}>
                        Removal request — {[s.first_name, s.last_name].join(' ')}
                      </div>
                      <textarea value={removeOpen[s.id]}
                        onChange={e => setRemoveOpen(prev => ({ ...prev, [s.id]: e.target.value }))}
                        placeholder="Explain why this student is leaving (e.g. moved away, no longer attending)…"
                        rows={2} style={{ width: '100%', fontSize: '.83rem', resize: 'vertical', marginBottom: 8, boxSizing: 'border-box' }} />
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button className="btn btn-danger btn-sm" disabled={removeBusy === s.id} onClick={() => submitRemoval(s)}>
                          {removeBusy === s.id ? 'Submitting…' : 'Submit Removal Request'}
                        </button>
                        <button className="btn btn-outline btn-sm" onClick={() => toggleRemove(s.id)}>Cancel</button>
                      </div>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {isToday && !loading && students.length > 0 && (
          <div style={{ marginTop: 12, padding: '10px 12px', background: '#f8fafc', borderRadius: 8,
            fontSize: '.78rem', color: 'var(--muted)', textAlign: 'center' }}>
            {present + late + absent + holiday} of {students.length} marked{isPunjabiGroup && ' · Unmarked students auto-marked absent at 9:30pm'}
          </div>
        )}
      </div>

      {history && (
        <div className="card">
          <div className="card-title">
            Attendance History {myGroups.length > 1 ? `— ${groupName}` : ''}
            <button className="btn btn-outline btn-sm" onClick={() => setHistory(false)}>Close</button>
          </div>
          {historyData.length === 0 ? (
            <div className="empty-state"><div className="icon">📋</div>No past registers found</div>
          ) : historyData.map(session => {
            const recs = session.records || []
            const p = recs.filter(r => r.status === 'present').length
            const l = recs.filter(r => r.status === 'late').length
            const a = recs.filter(r => r.status === 'absent').length
            const h = recs.filter(r => r.status === 'holiday').length
            return (
              <div key={session.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '10px 0',
                borderBottom: '1px solid var(--border)', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                <span style={{ fontWeight: 600, fontSize: '.9rem' }}>
                  {new Date(session.session_date + 'T12:00:00').toLocaleDateString('en-GB', { weekday: 'short' })} {fmtDate(session.session_date)}
                </span>
                <div style={{ display: 'flex', gap: 8, fontSize: '.8rem' }}>
                  <span style={{ color: '#16a34a', fontWeight: 700 }}>{p}P</span>
                  <span style={{ color: '#d97706', fontWeight: 700 }}>{l}L</span>
                  <span style={{ color: '#dc2626', fontWeight: 700 }}>{a}A</span>
                  {h > 0 && <span style={{ color: '#0284c7', fontWeight: 700 }}>{h}H</span>}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
