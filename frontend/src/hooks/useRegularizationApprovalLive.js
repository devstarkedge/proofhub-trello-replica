import { useContext, useEffect, useCallback } from 'react';
import AuthContext from '../context/AuthContext';
import WorkspaceContext from '../context/WorkspaceContext';
import useRegularizationApprovalStore from '../store/regularizationApprovalStore';

/**
 * Hook to keep pending regularization approval count live for Manager and Admin users.
 * The workspace sidebar owns synchronization. Other consumers subscribe to
 * the same queue and can explicitly refresh it.
 */
const useRegularizationApprovalLive = ({ synchronize = false } = {}) => {
  const { user } = useContext(AuthContext);
  const { currentWorkspace } = useContext(WorkspaceContext);
  const workspaceId = currentWorkspace?._id || null;

  const role = (user?.role || '').toLowerCase();
  // Manager, Admin (and HR) who can approve regularization requests
  const isApproverRole = ['admin', 'manager', 'hr'].includes(role);
  const enabled = Boolean(user && workspaceId && isApproverRole);

  const loadedWorkspaceId = useRegularizationApprovalStore((state) => state.workspaceId);
  const queue = useRegularizationApprovalStore((state) => state.queue);
  const pendingCount = useRegularizationApprovalStore((state) => state.pendingCount);
  const loading = useRegularizationApprovalStore((state) => state.loading);
  const load = useRegularizationApprovalStore((state) => state.load);
  const removeApproval = useRegularizationApprovalStore((state) => state.removeApproval);
  const restoreApproval = useRegularizationApprovalStore((state) => state.restoreApproval);
  const decideOptimistic = useRegularizationApprovalStore((state) => state.decideOptimistic);

  const refresh = useCallback(() => {
    if (enabled && workspaceId) {
      return load(workspaceId).catch(() => {});
    }
  }, [enabled, workspaceId, load]);

  useEffect(() => {
    if (!synchronize || !enabled) return;
    load(workspaceId).catch(() => {});
  }, [synchronize, enabled, workspaceId, load]);

  useEffect(() => {
    if (!synchronize || !enabled) return;

    const handleEvent = () => {
      refresh();
    };

    window.addEventListener('socket-attendance-regularization-requested', handleEvent);
    window.addEventListener('socket-attendance-regularization-decided', handleEvent);
    window.addEventListener('attendance-regularization-refresh', handleEvent);

    return () => {
      window.removeEventListener('socket-attendance-regularization-requested', handleEvent);
      window.removeEventListener('socket-attendance-regularization-decided', handleEvent);
      window.removeEventListener('attendance-regularization-refresh', handleEvent);
    };
  }, [synchronize, enabled, refresh]);

  const hasCurrentScope = enabled && loadedWorkspaceId === workspaceId;
  return {
    queue: hasCurrentScope ? queue : [],
    pendingCount: hasCurrentScope ? pendingCount : 0,
    loading: hasCurrentScope && loading,
    refresh,
    removeApproval,
    restoreApproval,
    decideOptimistic
  };
};

export default useRegularizationApprovalLive;
