import { businessReads } from './businessReadClient';
import axios from 'axios';
import { toast } from 'react-toastify';
import sessionApi from './api';
import { installScopedSessionTransport, sessionIdentity, isCurrentSession } from '../../../shared/sessionTransport.mjs';

const baseURL = import.meta.env.VITE_BACKEND_URL;

const api = axios.create({
  baseURL: `${baseURL}/api/attendance`,
  headers: { 'Content-Type': 'application/json' }, timeout:20000
});
installScopedSessionTransport(api, sessionApi, localStorage);

api.interceptors.request.use((config) => {
  const token = localStorage.getItem('token');
  if (token) config.headers.Authorization = `Bearer ${token}`;
  const workspaceId = localStorage.getItem('workspaceId');
  if (workspaceId && !config.headers.has('x-workspace-id')) config.headers.set('x-workspace-id', workspaceId);
  config.flowtaskIdentity ||= sessionIdentity(localStorage);
  return config;
},undefined,{synchronous:true});

api.interceptors.response.use(
  (response) => {
    const identity=response.config.flowtaskIdentity;
    if(identity&&!isCurrentSession(identity,localStorage))throw new DOMException('Attendance identity changed','AbortError');
    return response;
  },
  (error) => {
    const message = error.response?.data?.message || 'An error occurred';
    if (!error.config?.silent && !axios.isCancel(error) && ![403, 423].includes(error.response?.status) && error.response?.data?.code !== 'CHECKOUT_RECONFIRM_REQUIRED') toast.error(message);
    return Promise.reject(error);
  }
);

export const reportAttendanceActivity = (sample, keepalive) => api.post('/me/activity', sample, {
  silent: true, timeout: 10000, ...(keepalive ? { adapter: 'fetch', fetchOptions: { keepalive: true } } : {})
});

// ─── Setup ──────────────────────────────────────────────────────────────────
export const getTeamAttendance = async (params, signal) => (await api.get('/team', { params, signal })).data;
export const getTeamAttendanceMonth = async (userId, month, params, signal) => (await api.get(`/team/users/${userId}/months/${month}`, { params, signal })).data;
export const getTeamAttendanceDay = async (userId, workDateKey, params, signal) => (await api.get(`/team/users/${userId}/days/${workDateKey}`, { params, signal })).data;
// Display-only stale snapshots show their asOf time while the normal transport
// revalidates. They never authorize actions or extend the fresh read deadline.
const peekReport = (url, params) => {
  const snapshot = businessReads.peek('attendance', api, url, { params }, { staleMs: 60000 });
  return snapshot ? { data: snapshot.value.data?.data, stale: snapshot.stale } : null;
};
export const peekTeamAttendance = params => peekReport('/team', params);
export const peekTeamAttendanceMonth = (userId, month, params) => peekReport(`/team/users/${userId}/months/${month}`, params);
export const peekTeamAttendanceDay = (userId, workDateKey, params) => peekReport(`/team/users/${userId}/days/${workDateKey}`, params);
export const exportTeamAttendance = async (params, signal) => (await api.get('/team/export', { params, signal, responseType: 'blob', timeout: 120000 })).data;

export const setupAttendanceModule = async () => (await api.post('/setup')).data;

// ─── Self-service (check-in/out) ───────────────────────────────────────────
export const getMyTodayStatus = async () => (await api.get('/me/today')).data;
export const checkIn = async (payload) => (await api.post('/check-in', payload)).data;
export const getCheckoutPreview = async ({ silent = false } = {}) => (await api.get('/check-out/preview', { silent, headers: { 'Cache-Control':'no-cache' } })).data;
export const checkOut = async (payload) => (await api.post('/check-out', payload)).data;

// ─── Policy ─────────────────────────────────────────────────────────────────
export const getPolicyConfig = async () => (await api.get('/policy')).data;
export const createPolicy = async (payload) => (await api.post('/policy', payload)).data;
export const editPolicy = async (policyId, payload) => (await api.patch(`/policy/${policyId}`, payload)).data;
export const activatePolicy = async (policyId) => (await api.post(`/policy/${policyId}/activate`)).data;
export const archivePolicy = async (policyId) => (await api.post(`/policy/${policyId}/archive`)).data;

// ─── Shifts ─────────────────────────────────────────────────────────────────
export const getShifts = async (params = {}) => (await api.get('/shifts', { params })).data;
export const createShift = async (payload) => (await api.post('/shifts', payload)).data;
export const updateShift = async (shiftId, payload) => (await api.patch(`/shifts/${shiftId}`, payload)).data;
export const deactivateShift = async (shiftId) => (await api.post(`/shifts/${shiftId}/deactivate`)).data;

export const getShiftAssignments = async () => (await api.get('/shift-assignments')).data;
export const createShiftAssignment = async (payload) => (await api.post('/shift-assignments', payload)).data;
export const removeShiftAssignment = async (assignmentId) => (await api.post(`/shift-assignments/${assignmentId}/remove`)).data;

// ─── Locations ──────────────────────────────────────────────────────────────
export const getLocations = async (params = {}) => (await api.get('/locations', { params })).data;
export const createLocation = async (payload) => (await api.post('/locations', payload)).data;
export const updateLocation = async (locationId, payload) => (await api.patch(`/locations/${locationId}`, payload)).data;
export const deactivateLocation = async (locationId) => (await api.post(`/locations/${locationId}/deactivate`)).data;
export const activateLocation = async (locationId) => (await api.post(`/locations/${locationId}/activate`)).data;
export const deleteLocation = async (locationId) => (await api.post(`/locations/${locationId}/delete`)).data;
// No location-assignment endpoints — an active location is available to
// every attendance-eligible workspace member automatically (see backend
// attendanceGeofence.service.js#resolveEligibleLocations).

// ─── Work Mode Overrides ────────────────────────────────────────────────────
export const getWorkModeOverrides = async () => (await api.get('/work-mode-overrides')).data;
export const getWorkModeOverrideHistory = async (scopeType, scopeId) => (await api.get('/work-mode-overrides/history', { params: { scopeType, scopeId } })).data;
export const createWorkModeOverride = async (payload) => (await api.post('/work-mode-overrides', payload)).data;
export const updateWorkModeOverride = async (overrideId, payload) => (await api.patch(`/work-mode-overrides/${overrideId}`, payload)).data;
export const deactivateWorkModeOverride = async (overrideId) => (await api.post(`/work-mode-overrides/${overrideId}/deactivate`)).data;

export const getWorkModeScheduleRules = async (overrideId) => (await api.get(`/work-mode-overrides/${overrideId}/rules`)).data;
export const createWorkModeScheduleRule = async (overrideId, payload) => (await api.post(`/work-mode-overrides/${overrideId}/rules`, payload)).data;
export const deactivateWorkModeScheduleRule = async (ruleId) => (await api.post(`/work-mode-overrides/rules/${ruleId}/deactivate`)).data;

export const getWorkModeDateOverrides = async (overrideId) => (await api.get(`/work-mode-overrides/${overrideId}/date-overrides`)).data;
export const createWorkModeDateOverrides = async (overrideId, payload) => (await api.post(`/work-mode-overrides/${overrideId}/date-overrides`, payload)).data;
export const deactivateWorkModeDateOverride = async (dateOverrideId) => (await api.post(`/work-mode-overrides/date-overrides/${dateOverrideId}/deactivate`)).data;

// ─── Office Hours Overrides ─────────────────────────────────────────────────
export const getOfficeHoursOverrides = async () => (await api.get('/office-hours-overrides')).data;
export const getOfficeHoursOverrideHistory = async (scopeType, scopeId) => (await api.get('/office-hours-overrides/history', { params: { scopeType, scopeId } })).data;
export const createOfficeHoursOverride = async (payload) => (await api.post('/office-hours-overrides', payload)).data;
export const updateOfficeHoursOverride = async (overrideId, payload) => (await api.patch(`/office-hours-overrides/${overrideId}`, payload)).data;
export const deactivateOfficeHoursOverride = async (overrideId) => (await api.post(`/office-hours-overrides/${overrideId}/deactivate`)).data;

// ─── WFH requests ───────────────────────────────────────────────────────────
export const getMyWfhRequests = async () => (await api.get('/wfh/mine')).data;
export const submitWfhRequest = async (payload) => (await api.post('/wfh', payload)).data;
export const cancelWfhRequest = async (requestId) => (await api.post(`/wfh/${requestId}/cancel`)).data;
export const getWfhTimeline = async (requestId) => (await api.get(`/wfh/${requestId}/timeline`)).data;
export const getWfhApprovalQueue = async () => (await api.get('/wfh/approvals/queue')).data;
export const decideWfhApproval = async (approvalId, decision, comment) =>
  (await api.post(`/wfh/approvals/${approvalId}/decide`, { decision, comment })).data;

// ─── Regularization ─────────────────────────────────────────────────────────
export const getMyRegularizations = async () => (await api.get('/regularizations/mine')).data;
export const submitRegularization = async (payload) => (await api.post('/regularizations', payload)).data;
export const cancelRegularization = async (requestId) => (await api.post(`/regularizations/${requestId}/cancel`)).data;
export const getRegularizationTimeline = async (requestId) => (await api.get(`/regularizations/${requestId}/timeline`)).data;
export const getRegularizationApprovalQueue = async (workspaceId) =>
  (await api.get('/regularizations/approvals/queue', { headers: { 'X-Workspace-Id': workspaceId } })).data;
export const decideRegularizationApproval = async (approvalId, decision, comment) =>
  (await api.post(`/regularizations/approvals/${approvalId}/decide`, { decision, comment })).data;
export const submitManualCorrection = async (payload) => (await api.post('/manual-correction', payload)).data;

// ─── Role-based visibility (view/dashboard) ────────────────────────────────
export const getAttendanceAccess = async () => (await api.get('/access')).data;
export const getAttendanceView = async (params = {}) => (await api.get('/view', { params })).data;
export const getAttendanceDashboard = async (params = {}) => (await api.get('/dashboard', { params })).data;
export const getAttendanceSessionDetail = async (sessionId) => (await api.get(`/sessions/${sessionId}`)).data;

export default api;

export const getAttendanceOperation=async id=>(await api.get(`/operations/${id}`)).data.data;

export const getMyWorkTime = async (params = {}, { signal } = {}) => (await api.get('/me/work-time', { params, signal })).data;

businessReads.install(api, 'attendance', (url, config) => !/(?:^|\/)(?:today|access|preview|operations|export)(?:\/|$)/.test(url) && !config.responseType,
  config => !String(config.url).endsWith('/me/activity'));
