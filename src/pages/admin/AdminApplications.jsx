import { useEffect, useState } from 'react'
import { supabase } from '../../lib/supabase'
import { groupTeacherLabels } from '../../lib/primaryTeachers'
import { useAuth } from '../../hooks/useAuth'
import { logAction } from '../../lib/audit'
import { fmtDate } from '../../lib/dates'
import { notifyTeachersOfGroup } from '../../lib/notifications'
import { loadFormerStaff, formerStaffNameMap } from '../../lib/formerStaff'
import { medicalStatus, MEDICAL_STATUS_LABEL, hasMedicalNotes } from '../../lib/medical'
import { todayISO } from '../../lib/teacherAttendanceReport'
import { isTeachingStaff } from '../../lib/staff'
import { withRetry } from '../../lib/retry'

function pendingFirst(list) {
  return [...list].sort((a, b) => {
    const pa = a.status === 'pending' ? 0 : 1
    const pb = b.status === 'pending' ? 0 : 1
    if (pa !== pb) return pa - pb
    return new Date(b.created_at) - new Date(a.created_at)
  })
}

function calcAgeRange(students) {
  if (!students?.length) return null
  const now = new Date()
  const ages = students.map(s => {
    if (!s.date_of_birth) return null
    const d = new Date(s.date_of_birth)
    let a = now.getFullYear() - d.getFullYear()
    if (now.getMonth() < d.getMonth() || (now.getMonth() === d.getMonth() && now.getDate() < d.getDate())) a--
    return a
  }).filter(a => a !== null)
  if (!ages.length) return null
  const min = Math.min(...ages), max = Math.max(...ages)
  return min === max ? `${min}y` : `${min}–${max}y`
}

export default function AdminApplications({ readOnly }) {
  const { profile, hasRole } = useAuth()
  // DBS numbers: admins and registrars only - not adminView (agreed 05-11-2026)
  const canSeeDbs = hasRole('admin') || hasRole('registrar')
  const [tab, setTab]               = useState('students')
  const [studentApps, setStudentApps] = useState([])
  const [teacherApps, setTeacherApps] = useState([])
  const [transfers, setTransfers]   = useState([])
  const [removals, setRemovals]     = useState([])
  const [groups, setGroups]         = useState([])
  const [teacherMap, setTeacherMap] = useState({})
  const [userMap, setUserMap]       = useState({})
  const [loading, setLoading]       = useState(true)
  const [loadError, setLoadError]   = useState(null)   // shown with a Retry button
  const [busy, setBusy]             = useState(null)
  const [showGroupsSidebar, setShowGroupsSidebar] = useState(false)  // mobile only — desktop always shows it

  useEffect(() => { load(canSeeDbs) }, [canSeeDbs])

  async function load(withDbs = canSeeDbs) {
    try {
      // Each list is retried if the server is busy. If one still fails, keep
      // what's on screen and say so with a Retry button - before 17-12-2026 a
      // failure just showed empty lists, as if there were no applications.
      const formerP = loadFormerStaff()   // never fails - [] on error
      const results = await Promise.all([
        withRetry(() => supabase.from('parent_applications').select('*').order('created_at', { ascending: false })),
        withRetry(() => supabase.from('teacher_applications')
          .select(withDbs ? '*' : 'id, full_name, email, phone, preferred_group, experience, status, reviewed_at, created_at, auth_user_id, assigned_group_id, reviewed_by')
          .order('created_at', { ascending: false })),
        withRetry(() => supabase.from('groups').select('id, name, teacher_id, students(date_of_birth)').eq('active', true).order('name')),
        withRetry(() => supabase.from('transfer_requests').select('*, students(date_of_birth, medical_notes)')
          .eq('request_type', 'transfer').order('created_at', { ascending: false })),
        withRetry(() => supabase.from('transfer_requests').select('*, students(date_of_birth, medical_notes, archived_at, archived_by_name)')
          .eq('request_type', 'removal').order('created_at', { ascending: false })),
        withRetry(() => supabase.from('users').select('id, name, role, extra_roles')),
        withRetry(() => supabase.from('teacher_groups').select('teacher_id, group_id, role')),
      ])
      const failed = results.find(r => r.error)
      if (failed) throw failed.error
      const [{ data: sa }, { data: ta }, { data: gr }, { data: tr }, { data: rm }, { data: us }, { data: tg }] = results
      const former = await formerP
      const teacherUsers = (us || []).filter(isTeachingStaff)
      const tMap = Object.fromEntries(teacherUsers.map(u => [u.id, u.name]))
      setTeacherMap(tMap)
      // Former staff first so a current account always wins
      setUserMap({ ...formerStaffNameMap(former), ...Object.fromEntries((us || []).map(u => [u.id, u.name])) })
      // Primary teacher(s) per group - several come out as "Harpreet S. & Jaspreet K."
      const teacherLabels = groupTeacherLabels(gr, tg, id => tMap[id])
      setStudentApps(pendingFirst(sa || []))
      setTeacherApps(pendingFirst(ta || []))
      setGroups((gr || []).map(g => ({ ...g, teacherName: teacherLabels[g.id] })))
      setTransfers(pendingFirst(tr || []))
      setRemovals(pendingFirst(rm || []))
      setLoadError(null)
    } catch (err) {
      console.error('Applications load error:', err)
      setLoadError(err?.message || 'Could not load')
    } finally {
      setLoading(false)
    }
  }

  async function approveStudent(app, groupId) {
    if (readOnly) return
    setBusy(app.id)
    try {
      // Claim the application FIRST (only if it's still pending). If it was
      // already approved - a double click, or a retry after an error - stop
      // here, so the same child can never be added twice (health check
      // 27-11-2026: approving used to add the student first, and a failure
      // marking the application left it pending for a second approve).
      const { data: claimed, error: claimErr } = await supabase.from('parent_applications')
        .update({ status: 'approved', reviewed_at: new Date().toISOString(), assigned_group_id: groupId || null, reviewed_by: profile.id })
        .eq('id', app.id).eq('status', 'pending')
        .select('id')
      if (claimErr) throw claimErr
      if (!claimed?.length) {
        alert('This application has already been dealt with - it may have been approved a moment ago. The list will now refresh.')
        load()
        return
      }
      const { error } = await supabase.from('students').insert({
        first_name: app.first_name, middle_name: app.middle_name, last_name: app.last_name,
        date_of_birth: app.date_of_birth, medical_notes: app.medical_notes,
        has_medical_condition: app.has_medical_condition ?? null,
        house_no: app.house_no, street_name: app.street_name, town: app.town, postcode: app.postcode,
        parent_name: app.parent_name, relationship: app.relationship,
        phone: app.phone, secondary_phone: app.secondary_phone, email: app.email,
        photo_consent: app.photo_consent, date_joined: todayISO(),
        active: true, group_id: groupId || null,
      })
      if (error) {
        // Adding the student failed - put the application back to pending so
        // it can simply be approved again
        await supabase.from('parent_applications')
          .update({ status: 'pending', reviewed_at: null, assigned_group_id: null, reviewed_by: null })
          .eq('id', app.id)
        throw error
      }
      const studentName = [app.first_name, app.middle_name, app.last_name].filter(Boolean).join(' ')
      const grp = groups.find(g => g.id === groupId)
      logAction(profile, 'Approved student application', grp ? `${studentName} → ${grp.name}` : studentName).catch(() => {})
      if (groupId) notifyTeachersOfGroup(groupId, `New student added to your group: ${studentName}`).catch(() => {})
      alert(grp
        ? `✓ ${studentName} has been approved and added to ${grp.name}.`
        : `✓ ${studentName} has been approved. No group assigned — remember to assign them later.`
      )
      load()
    } catch (err) { alert('Error: ' + err.message) }
    finally { setBusy(null) }
  }

  async function rejectStudent(app) {
    if (readOnly) return
    setBusy(app.id)
    const { error } = await supabase.from('parent_applications').update({ status: 'rejected', reviewed_at: new Date().toISOString(), reviewed_by: profile.id }).eq('id', app.id)
    setBusy(null)
    if (error) { alert('Could not reject: ' + error.message); return }
    logAction(profile, 'Rejected student application', [app.first_name, app.middle_name, app.last_name].filter(Boolean).join(' ')).catch(() => {})
    load()
  }

  async function approveTeacher(app, groupId) {
    if (readOnly) return
    setBusy(app.id)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch(
        `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/create-teacher`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
          body: JSON.stringify({ email: app.email, name: app.full_name, group_id: groupId || null, application_id: app.id, auth_user_id: app.auth_user_id || null }),
        }
      )
      const result = await res.json()
      if (result.error) throw new Error(result.error)
      const grpMsg = result.groupName ? '\nGroup: ' + result.groupName : '\nNo group assigned yet.'
      alert('Teacher approved!\n\nAn email has been sent to ' + app.email + grpMsg + '\n\nThey can now log in using the password they set during registration.')
      logAction(profile, 'Approved teacher application', result.groupName ? `${app.full_name} → ${result.groupName}` : app.full_name).catch(() => {})
      load()
    } catch (err) { alert('Error: ' + err.message) }
    finally { setBusy(null) }
  }

  async function rejectTeacher(app) {
    if (readOnly) return
    setBusy(app.id)
    const { error } = await supabase.from('teacher_applications').update({ status: 'rejected', reviewed_at: new Date().toISOString(), reviewed_by: profile.id }).eq('id', app.id)
    setBusy(null)
    if (error) { alert('Could not reject: ' + error.message); return }
    logAction(profile, 'Rejected teacher application', app.full_name).catch(() => {})
    load()
  }

  async function approveTransfer(tr, toGroupId) {
    if (readOnly) return
    if (!toGroupId) { alert('Please select a destination group'); return }
    setBusy(tr.id)
    try {
      // Check each step really worked before saying the child was moved
      const { data: moved, error: moveErr } = await supabase.from('students')
        .update({ group_id: toGroupId }).eq('id', tr.student_id).select('id')
      if (moveErr) throw moveErr
      if (!moved?.length) throw new Error(`${tr.student_name} could not be moved (student not found, or no permission).`)
      const grp = groups.find(g => g.id === toGroupId)
      const { error: trErr } = await supabase.from('transfer_requests').update({
        status: 'approved', to_group_id: toGroupId, reviewed_at: new Date().toISOString(), reviewed_by: profile.id,
      }).eq('id', tr.id)
      if (trErr) throw new Error(`${tr.student_name} was moved, but the request could not be marked approved: ${trErr.message}`)
      alert(`${tr.student_name} has been moved to ${grp?.name || 'the selected group'}.`)
      logAction(profile, 'Approved transfer request', `${tr.student_name} → ${grp?.name || 'new group'}`).catch(() => {})
      notifyTeachersOfGroup(toGroupId, `New student transferred to your group: ${tr.student_name}`).catch(() => {})
      load()
    } catch (err) { alert('Error: ' + err.message) }
    finally { setBusy(null) }
  }

  // Removal requests come from the Remove button on the teacher's register
  // (transfer_requests, request_type 'removal'). Approving archives the
  // student with the reason and who asked, as the Students page used to.
  async function approveRemoval(req) {
    if (readOnly) return
    if (!confirm(`Archive ${req.student_name}? They will be moved to the Archive with this reason.`)) return
    setBusy(req.id)
    try {
      const now = new Date().toISOString()
      const { error: e1 } = await supabase.from('students').update({
        active: false,
        archived_at: now,
        archived_by_id: profile.id,
        archived_by_name: profile.name,
        deletion_reason: req.reason || null,
        deletion_requested_by_name: userMap[req.requested_by] || null,
      }).eq('id', req.student_id)
      if (e1) throw e1
      const { error: e2 } = await supabase.from('transfer_requests').update({
        status: 'approved', reviewed_at: now, reviewed_by: profile.id,
      }).eq('id', req.id)
      if (e2) throw e2
      logAction(profile, 'Approved student removal', req.student_name).catch(() => {})
      load()
    } catch (err) { alert('Error: ' + err.message) }
    finally { setBusy(null) }
  }

  async function rejectRemoval(req) {
    if (readOnly) return
    setBusy(req.id)
    try {
      const { error } = await supabase.from('transfer_requests').update({
        status: 'rejected', reviewed_at: new Date().toISOString(), reviewed_by: profile.id,
      }).eq('id', req.id)
      if (error) throw error
      logAction(profile, 'Rejected student removal', req.student_name).catch(() => {})
      load()
    } catch (err) { alert('Error: ' + err.message) }
    finally { setBusy(null) }
  }

  async function clearApp(table, id) {
    if (!confirm('Permanently delete this application? This cannot be undone.')) return
    setBusy(id)
    try {
      // For teacher applications, also remove the orphaned auth account so they can re-register
      if (table === 'teacher_applications') {
        const app = teacherApps.find(a => a.id === id)
        if (app?.auth_user_id) {
          const { data: { session } } = await supabase.auth.getSession()
          await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/admin-user-action`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
            body: JSON.stringify({ action: 'delete', userId: app.auth_user_id }),
          })
        }
      }
      const { error } = await supabase.from(table).delete().eq('id', id)
      if (error) throw error
      const clearAction = table === 'parent_applications' ? 'Cleared student application'
        : table === 'teacher_applications' ? 'Cleared teacher application'
        : removals.some(a => a.id === id) ? 'Cleared removal request'
        : 'Cleared transfer request'
      const clearDetail = table === 'parent_applications'
        ? [studentApps.find(a => a.id === id)].filter(Boolean).map(a => [a.first_name, a.last_name].filter(Boolean).join(' '))[0]
        : table === 'teacher_applications'
        ? teacherApps.find(a => a.id === id)?.full_name
        : [...transfers, ...removals].find(a => a.id === id)?.student_name
      logAction(profile, clearAction, clearDetail || null).catch(() => {})
      load()
    } catch (err) {
      alert('Error: ' + err.message)
    } finally {
      setBusy(null)
    }
  }

  async function rejectTransfer(tr) {
    if (readOnly) return
    setBusy(tr.id)
    const { error } = await supabase.from('transfer_requests').update({ status: 'rejected', reviewed_at: new Date().toISOString(), reviewed_by: profile.id }).eq('id', tr.id)
    setBusy(null)
    if (error) { alert('Could not reject: ' + error.message); return }
    logAction(profile, 'Rejected transfer request', tr.student_name).catch(() => {})
    load()
  }

  function calcAge(dob) {
    if (!dob) return null
    const d = new Date(dob), now = new Date()
    let a = now.getFullYear() - d.getFullYear()
    if (now.getMonth() < d.getMonth() || (now.getMonth() === d.getMonth() && now.getDate() < d.getDate())) a--
    return a
  }

  const pending = {
    students:  studentApps.filter(a => a.status === 'pending').length,
    teachers:  teacherApps.filter(a => a.status === 'pending').length,
    transfers: transfers.filter(a => a.status === 'pending').length,
    removals:  removals.filter(a => a.status === 'pending').length,
  }

  if (loading) return <div className="spinner" />

  const GroupsSidebar = () => (
    <div className={`groups-sidebar ${showGroupsSidebar ? 'open' : ''}`}
      style={{ width: 280, flexShrink: 0, position: 'sticky', top: 16, alignSelf: 'flex-start',
      maxHeight: 'calc(100vh - 80px)', display: 'flex', flexDirection: 'column',
      background: 'white', borderRadius: 12, border: '1px solid var(--border)',
      boxShadow: '0 4px 20px rgba(30,26,110,.08)', overflow: 'hidden' }}>
      <div style={{ padding: '11px 14px', borderBottom: '1px solid var(--border)',
        fontWeight: 800, fontSize: '.82rem', color: 'var(--primary)', flexShrink: 0,
        display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        Groups Reference
        <button className={`groups-sidebar-close-btn ${showGroupsSidebar ? 'open' : ''}`}
          onClick={() => setShowGroupsSidebar(false)}
          style={{ background: 'none', border: 'none', cursor: 'pointer',
            color: 'var(--primary)', fontSize: '1.1rem', lineHeight: 1, padding: 0 }}>
          ×
        </button>
      </div>
      <div style={{ overflowY: 'auto', flex: 1 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '.78rem', fontVariantNumeric: 'tabular-nums' }}>
          <thead>
            <tr style={{ background: '#f8fafc', position: 'sticky', top: 0 }}>
              <th style={{ padding: '7px 10px', textAlign: 'left', fontWeight: 700, fontSize: '.67rem',
                textTransform: 'uppercase', letterSpacing: '.06em', color: '#94a3b8',
                borderBottom: '1px solid var(--border)' }}>Group</th>
              <th style={{ padding: '7px 8px', textAlign: 'left', fontWeight: 700, fontSize: '.67rem',
                textTransform: 'uppercase', letterSpacing: '.06em', color: '#94a3b8',
                borderBottom: '1px solid var(--border)' }}>Teacher</th>
              <th style={{ padding: '7px 8px', textAlign: 'center', fontWeight: 700, fontSize: '.67rem',
                textTransform: 'uppercase', letterSpacing: '.06em', color: '#94a3b8',
                borderBottom: '1px solid var(--border)' }}>No.</th>
              <th style={{ padding: '7px 10px', textAlign: 'left', fontWeight: 700, fontSize: '.67rem',
                textTransform: 'uppercase', letterSpacing: '.06em', color: '#94a3b8',
                borderBottom: '1px solid var(--border)' }}>Ages</th>
            </tr>
          </thead>
          <tbody>
            {groups.map(g => {
              const range = calcAgeRange(g.students)
              const count = g.students?.length ?? 0
              const countColor = count >= 30 ? '#dc2626' : count >= 25 ? '#d97706' : '#16a34a'
              // Several primaries are already shortened ("Harpreet S. & Jaspreet K.")
              const teacherShort = g.teacherName?.includes(' & ') ? g.teacherName
                : g.teacherName ? g.teacherName.split(' ').map((w, i, a) => i === a.length - 1 ? w[0] + '.' : w).join(' ')
                : null
              return (
                <tr key={g.id} style={{ borderBottom: '1px solid #f8fafc' }}>
                  <td style={{ padding: '7px 10px', fontWeight: 600, color: 'var(--text)', whiteSpace: 'nowrap' }}>{g.name}</td>
                  <td style={{ padding: '7px 8px', color: g.teacherName ? '#475569' : '#cbd5e1',
                    fontSize: '.74rem', fontStyle: g.teacherName ? 'normal' : 'italic', whiteSpace: 'nowrap' }}>
                    {teacherShort || '—'}
                  </td>
                  <td style={{ padding: '7px 8px', textAlign: 'center', fontWeight: 700, color: countColor, whiteSpace: 'nowrap' }}>{count}</td>
                  <td style={{ padding: '7px 10px', color: '#64748b', fontSize: '.74rem', whiteSpace: 'nowrap' }}>{range || '—'}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <div style={{ padding: '7px 10px', borderTop: '1px solid var(--border)', fontSize: '.67rem',
        color: '#94a3b8', display: 'flex', gap: 10, flexShrink: 0 }}>
        <span style={{ color: '#16a34a', fontWeight: 700 }}>● &lt;25</span>
        <span style={{ color: '#d97706', fontWeight: 700 }}>● 25–29</span>
        <span style={{ color: '#dc2626', fontWeight: 700 }}>● 30+</span>
      </div>
    </div>
  )

  return (
    <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
      {loadError && (
        <div role="alert" style={{ background: '#fef3c7', border: '1px solid #f59e0b', color: '#78350f',
          borderRadius: 8, padding: '10px 12px', marginBottom: 12, display: 'flex', gap: 10,
          alignItems: 'center', flexWrap: 'wrap', fontSize: '.85rem' }}>
          <span style={{ flex: 1, minWidth: 200 }}>
            Couldn't load the latest applications - the server is busy or the connection dropped.
            {' '}What's shown may be out of date.
          </span>
          <button className="btn btn-sm" onClick={() => load()}>Retry</button>
        </div>
      )}
      <button className="groups-sidebar-toggle-btn btn btn-outline btn-sm"
        onClick={() => setShowGroupsSidebar(true)}>
        📋 Groups Reference
      </button>
      <div className={`groups-sidebar-backdrop ${showGroupsSidebar ? 'open' : ''}`}
        onClick={() => setShowGroupsSidebar(false)} />
      <div className="screen-toggle">
        <button className={`toggle-btn ${tab === 'students' ? 'active' : ''}`} onClick={() => setTab('students')}>
          Student Applications {pending.students > 0 && <span className="badge">{pending.students}</span>}
        </button>
        <button className={`toggle-btn ${tab === 'teachers' ? 'active' : ''}`} onClick={() => setTab('teachers')}>
          Teacher Applications {pending.teachers > 0 && <span className="badge">{pending.teachers}</span>}
        </button>
        <button className={`toggle-btn ${tab === 'transfers' ? 'active' : ''}`} onClick={() => setTab('transfers')}>
          Transfer Requests {pending.transfers > 0 && <span className="badge">{pending.transfers}</span>}
        </button>
        <button className={`toggle-btn ${tab === 'removals' ? 'active' : ''}`} onClick={() => setTab('removals')}>
          Removal Requests {pending.removals > 0 && <span className="badge">{pending.removals}</span>}
        </button>
      </div>

      {tab === 'students' && (
        <>
          {studentApps.length === 0 && <div className="empty-state"><div className="icon">📝</div>No student applications</div>}
          {studentApps.map(app => {
            const age = calcAge(app.date_of_birth)
            return (
            <ApplicationCard key={app.id} status={app.status}>
              <div className="app-header">
                <div>
                  <div className="app-name">{[app.first_name, app.middle_name, app.last_name].filter(Boolean).join(' ')}</div>
                  <div className="app-meta">
                    {age !== null && <span>Age: {age}y · </span>}
                    DOB: {fmtDate(app.date_of_birth)} · Applied: {fmtDate(app.created_at)}
                  </div>
                </div>
                <span className={`tag tag-${app.status}`}>{app.status}</span>
              </div>
              <div className="app-details">
                {app.status === 'approved' && (() => {
                  const grp = groups.find(g => g.id === app.assigned_group_id)
                  return (
                    <>
                      <Detail label="Group" value={grp?.name || '—'} />
                      <Detail label="Teacher" value={grp?.teacherName || '—'} />
                    </>
                  )
                })()}
                <Detail label="Parent/Guardian" value={app.parent_name} />
                <Detail label="Relationship" value={app.relationship} />
                <Detail label="Phone" value={app.phone} />
                <Detail label="Secondary Phone" value={app.secondary_phone || '—'} />
                <Detail label="Email" value={app.email || '—'} />
                <Detail label="Address" value={[app.house_no, app.street_name, app.town, app.postcode].filter(Boolean).join(', ')} />
                <Detail label="Medical Condition / Allergy" value={medicalStatus(app) === 'yes' && hasMedicalNotes(app.medical_notes) ? app.medical_notes : MEDICAL_STATUS_LABEL[medicalStatus(app)]} />
                <Detail label="Photo Consent" value={app.photo_consent ? 'Yes' : 'No'} />
                {app.status !== 'pending' && (
                  <Detail label={app.status === 'approved' ? 'Approved By' : 'Rejected By'} value={userMap[app.reviewed_by] || 'Unknown'} />
                )}
              </div>
              {!readOnly && (
                <div>
                  {app.status === 'pending' && (
                    <StudentApproveForm app={app} groups={groups} onApprove={approveStudent} onReject={rejectStudent} busy={busy} />
                  )}
                  <div style={{ marginTop: app.status === 'pending' ? 8 : 0 }}>
                    <button className="btn btn-outline btn-sm" disabled={busy === app.id}
                      onClick={() => clearApp('parent_applications', app.id)}
                      style={{ color: '#94a3b8', borderColor: '#cbd5e1' }}>
                      {busy === app.id ? '…' : 'Clear'}
                    </button>
                  </div>
                </div>
              )}
            </ApplicationCard>
          )})}

        </>
      )}

      {tab === 'teachers' && (
        <>
          {teacherApps.length === 0 && <div className="empty-state"><div className="icon">👩‍🏫</div>No teacher applications</div>}
          {teacherApps.map(app => (
            <ApplicationCard key={app.id} status={app.status}>
              <div className="app-header">
                <div>
                  <div className="app-name">{app.full_name}</div>
                  <div className="app-meta">Applied: {fmtDate(app.created_at)}</div>
                </div>
                <span className={`tag tag-${app.status}`}>{app.status}</span>
              </div>
              <div className="app-details">
                {app.status === 'approved' && (
                  <Detail label="Group" value={groups.find(g => g.id === app.assigned_group_id)?.name || '—'} />
                )}
                <Detail label="Email" value={app.email} />
                <Detail label="Phone" value={app.phone} />
                <Detail label="Preferred Group" value={app.preferred_group || '—'} />
                {canSeeDbs && <Detail label="DBS Number" value={app.dbs_number || '—'} />}
                <Detail label="Experience" value={app.experience || '—'} />
                {app.status !== 'pending' && (
                  <Detail label={app.status === 'approved' ? 'Approved By' : 'Rejected By'} value={userMap[app.reviewed_by] || 'Unknown'} />
                )}
              </div>
              {!readOnly && (
                <div>
                  {app.status === 'pending' && (
                    <TeacherApproveForm app={app} groups={groups} onApprove={approveTeacher} onReject={rejectTeacher} busy={busy} />
                  )}
                  <div style={{ marginTop: app.status === 'pending' ? 8 : 0 }}>
                    <button className="btn btn-outline btn-sm" disabled={busy === app.id}
                      onClick={() => clearApp('teacher_applications', app.id)}
                      style={{ color: '#94a3b8', borderColor: '#cbd5e1' }}>
                      {busy === app.id ? '…' : 'Clear Application'}
                    </button>
                  </div>
                </div>
              )}
            </ApplicationCard>
          ))}
        </>
      )}

      {tab === 'transfers' && (
        <>
          {transfers.length === 0 && <div className="empty-state"><div className="icon">↔️</div>No transfer requests</div>}
          {transfers.map(tr => (
            <ApplicationCard key={tr.id} status={tr.status}>
              <div className="app-header">
                <div>
                  <div className="app-name">{tr.student_name}</div>
                  <div className="app-meta">
                    {calcAge(tr.students?.date_of_birth) !== null && <span>Age: {calcAge(tr.students?.date_of_birth)}y · </span>}
                    From: {tr.from_group_name || '—'} · Requested: {fmtDate(tr.created_at)}
                  </div>
                  <div className="app-meta">
                    Submitted by: {teacherMap[tr.requested_by] || userMap[tr.requested_by] || 'Unknown'}
                  </div>
                </div>
                <span className={`tag tag-${tr.status}`}>{tr.status}</span>
              </div>
              <div className="app-details">
                <Detail label="Reason for Transfer" value={tr.reason} />
                {tr.requested_to_group_name && <Detail label="Requested Destination" value={tr.requested_to_group_name} />}
                {tr.to_group_id && <Detail label="Moved To" value={groups.find(g => g.id === tr.to_group_id)?.name || '—'} />}
                {hasMedicalNotes(tr.students?.medical_notes) && (
                  <Detail label="Medical Notes" value={tr.students.medical_notes} />
                )}
                {tr.status !== 'pending' && (
                  <Detail label={tr.status === 'approved' ? 'Approved By' : 'Rejected By'} value={userMap[tr.reviewed_by] || 'Unknown'} />
                )}
              </div>
              {!readOnly && (
                <div>
                  {tr.status === 'pending' && (
                    <TransferApproveForm tr={tr} groups={groups} onApprove={approveTransfer} onReject={rejectTransfer} busy={busy} />
                  )}
                  <div style={{ marginTop: tr.status === 'pending' ? 8 : 0 }}>
                    <button className="btn btn-outline btn-sm" disabled={busy === tr.id}
                      onClick={() => clearApp('transfer_requests', tr.id)}
                      style={{ color: '#94a3b8', borderColor: '#cbd5e1' }}>
                      {busy === tr.id ? '…' : 'Clear'}
                    </button>
                  </div>
                </div>
              )}
            </ApplicationCard>
          ))}
        </>
      )}

      {tab === 'removals' && (
        <>
          {removals.length === 0 && <div className="empty-state"><div className="icon">🗂️</div>No removal requests</div>}
          {removals.map(rm => {
            // Older approvals didn't record the reviewer - the archive entry says who archived them
            const decidedBy = userMap[rm.reviewed_by]
              || (rm.status === 'approved' ? rm.students?.archived_by_name : null) || 'Unknown'
            const decidedAt = rm.reviewed_at || (rm.status === 'approved' ? rm.students?.archived_at : null)
            return (
              <ApplicationCard key={rm.id} status={rm.status}>
                <div className="app-header">
                  <div>
                    <div className="app-name">{rm.student_name}</div>
                    <div className="app-meta">
                      {calcAge(rm.students?.date_of_birth) !== null && <span>Age: {calcAge(rm.students?.date_of_birth)}y · </span>}
                      From: {rm.from_group_name || '—'} · Requested: {fmtDate(rm.created_at)}
                    </div>
                    <div className="app-meta">
                      Submitted by: {userMap[rm.requested_by] || 'Unknown'}
                    </div>
                  </div>
                  <span className={`tag tag-${rm.status}`}>{rm.status}</span>
                </div>
                <div className="app-details">
                  <Detail label="Reason for Removal" value={rm.reason || '—'} />
                  {hasMedicalNotes(rm.students?.medical_notes) && (
                    <Detail label="Medical Notes" value={rm.students.medical_notes} />
                  )}
                  {rm.status !== 'pending' && (
                    <Detail label={rm.status === 'approved' ? 'Approved By' : 'Rejected By'}
                      value={decidedAt ? `${decidedBy} · ${fmtDate(decidedAt)}` : decidedBy} />
                  )}
                </div>
                {!readOnly && (
                  <div>
                    {rm.status === 'pending' && (
                      <div className="app-actions">
                        <button className="btn btn-danger btn-sm" disabled={busy === rm.id} onClick={() => approveRemoval(rm)}>
                          {busy === rm.id ? '…' : 'Approve & Archive'}
                        </button>
                        <button className="btn btn-outline btn-sm" disabled={busy === rm.id} onClick={() => rejectRemoval(rm)}>Reject</button>
                      </div>
                    )}
                    <div style={{ marginTop: rm.status === 'pending' ? 8 : 0 }}>
                      <button className="btn btn-outline btn-sm" disabled={busy === rm.id}
                        onClick={() => clearApp('transfer_requests', rm.id)}
                        style={{ color: '#94a3b8', borderColor: '#cbd5e1' }}>
                        {busy === rm.id ? '…' : 'Clear'}
                      </button>
                    </div>
                  </div>
                )}
              </ApplicationCard>
            )
          })}
        </>
      )}
      </div>
      <GroupsSidebar />
    </div>
  )
}

function ApplicationCard({ status, children }) {
  return <div className={`application-card ${status}`}>{children}</div>
}

function Detail({ label, value }) {
  return (
    <div className="app-detail-item">
      <div className="app-detail-label">{label}</div>
      <div style={{ fontWeight: 600 }}>{value}</div>
    </div>
  )
}

function StudentApproveForm({ app, groups, onApprove, onReject, busy }) {
  const [groupId, setGroupId] = useState('')
  return (
    <div className="app-actions">
      <select value={groupId} onChange={e => setGroupId(e.target.value)}
        style={{ flex: 1, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border)', fontSize: '.84rem' }}>
        <option value="">Assign to group (optional)</option>
        {groups.map(g => {
          const range = calcAgeRange(g.students)
          return <option key={g.id} value={g.id}>{g.name}{g.teacherName ? ` — ${g.teacherName}` : ''}{range ? ` (${range})` : ''}</option>
        })}
      </select>
      <button className="btn btn-success btn-sm" disabled={busy === app.id} onClick={() => onApprove(app, groupId || null)}>
        {busy === app.id ? '…' : 'Approve & Add'}
      </button>
      <button className="btn btn-danger btn-sm" disabled={busy === app.id} onClick={() => onReject(app)}>Reject</button>
    </div>
  )
}

function TeacherApproveForm({ app, groups, onApprove, onReject, busy }) {
  const [groupId, setGroupId] = useState('')
  return (
    <div className="app-actions">
      <select value={groupId} onChange={e => setGroupId(e.target.value)}
        style={{ flex: 1, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border)', fontSize: '.84rem' }}>
        <option value="">Assign group (optional)</option>
        {groups.map(g => {
          const range = calcAgeRange(g.students)
          return <option key={g.id} value={g.id}>{g.name}{g.teacherName ? ` — ${g.teacherName}` : ''}{range ? ` (${range})` : ''}</option>
        })}
      </select>
      <button className="btn btn-success btn-sm" disabled={busy === app.id} onClick={() => onApprove(app, groupId || null)}>
        {busy === app.id ? '…' : 'Approve'}
      </button>
      <button className="btn btn-danger btn-sm" disabled={busy === app.id} onClick={() => onReject(app)}>Reject</button>
    </div>
  )
}

function TransferApproveForm({ tr, groups, onApprove, onReject, busy }) {
  const [toGroupId, setToGroupId] = useState(tr.requested_to_group_id || '')
  return (
    <div className="app-actions">
      <select value={toGroupId} onChange={e => setToGroupId(e.target.value)}
        style={{ flex: 1, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border)', fontSize: '.84rem' }}>
        <option value="">Select destination group…</option>
        {groups.filter(g => g.id !== tr.from_group_id).map(g => {
          const range = calcAgeRange(g.students)
          return <option key={g.id} value={g.id}>{g.name}{g.teacherName ? ` — ${g.teacherName}` : ''}{range ? ` (${range})` : ''}</option>
        })}
      </select>
      <button className="btn btn-success btn-sm" disabled={busy === tr.id} onClick={() => onApprove(tr, toGroupId)}>
        {busy === tr.id ? '…' : 'Approve & Move'}
      </button>
      <button className="btn btn-danger btn-sm" disabled={busy === tr.id} onClick={() => onReject(tr)}>Reject</button>
    </div>
  )
}
