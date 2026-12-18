import { cardRefreshPlan } from '../../../shared/realtimeInvalidation.mjs';
import { responseStatus } from '../../../shared/readFailure.mjs';
import { useLocation } from 'react-router-dom';
import React, { useState, useEffect, useContext, useRef, useCallback, useMemo } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { X, AlignLeft, Tag, AlertCircle, MessageSquare, Activity, RefreshCw } from "lucide-react";
import Database from "../services/database";
import commentService from "../services/commentService";
import AuthContext from "../context/AuthContext";
import { toast } from "react-toastify";
import useWorkflowStore from "../store/workflowStore";
import useDepartmentStore from "../store/departmentStore";
import useModalHierarchyStore from "../store/modalHierarchyStore";
import useAttachmentStore, { getEntityKey } from "../store/attachmentStore";
import CardDescription from "./CardDetailModal/CardDescription";
import TimeTrackingSection from "./CardDetailModal/TimeTrackingSection";
import TaskLiveTimeSummary from "./Tracking/TaskLiveTimeSummary";
import SubtasksSection from "./CardDetailModal/SubtasksSection";
import AttachmentsSection from "./CardDetailModal/AttachmentsSection";
import CommentsSection from "./CardDetailModal/CommentsSection";
import ActivitySection from "./CardDetailModal/ActivitySection";
import TabsContainer from "./CardDetailModal/TabsContainer";
import CardSidebar from "./CardDetailModal/CardSidebar";
import BreadcrumbNavigation from "./hierarchy/BreadcrumbNavigation";
import CardActionMenu from "./CardDetailModal/CardActionMenu";
import RecurringSettingsModal from "./RecurringSettingsModal";
import DeletePopup from "./ui/DeletePopup";
import ArchiveConfirmationModal from "./ui/ArchiveConfirmationModal";
import RestoreConfirmationModal from "./ui/RestoreConfirmationModal";
import UnsavedChangesModal from "./ui/UnsavedChangesModal";
import useBilledTimeAccess from "../hooks/useBilledTimeAccess";
import useUnsavedChanges from "../hooks/useUnsavedChanges";

const themeOverlay = {
  blue: 'bg-blue-950/60',
  purple: 'bg-purple-950/50',
  pink: 'bg-pink-950/50'
};

const CardDetailModal = React.memo(({
  card,
  onClose,
  onUpdate,
  onDelete,
  onMoveCard,
  onOpenChild,
  depth = 0,
  theme = 'blue',
  onLabelUpdate
}) => {
  const { user } = useContext(AuthContext);
  const notificationLocation = useLocation();
  // Memoize card props to avoid unnecessary re-renders
  const initialCard = React.useMemo(() => card, [card]);
  const [title, setTitle] = useState(initialCard.title);
  const [description, setDescription] = useState(initialCard.description || "");
  const [assignees, setAssignees] = useState(
    initialCard.assignees ? initialCard.assignees.map((a) => (typeof a === 'object' ? a._id : a)).filter(Boolean) : []
  );
  const [priority, setPriority] = useState(initialCard.priority || "");
  const [status, setStatus] = useState(initialCard.status || "");
  const [availableStatuses, setAvailableStatuses] = useState([]);
  const [dueDate, setDueDate] = useState(
    initialCard.dueDate ? new Date(initialCard.dueDate).toISOString().split("T")[0] : ""
  );
  const [startDate, setStartDate] = useState(
    initialCard.startDate ? new Date(initialCard.startDate).toISOString().split("T")[0] : ""
  );
  const [labels, setLabels] = useState(initialCard.labels || []);
  const [comments, setComments] = useState([]);
  const [newComment, setNewComment] = useState("");
  const [activities, setActivities] = useState([]);
  const [activitiesLoading, setActivitiesLoading] = useState(false);
  const [activeTab, setActiveTab] = useState("comments");
  const [subtasks, setSubtasks] = useState([]);
  const [subtasksLoading, setSubtasksLoading] = useState(false);
  const [newSubtaskTitle, setNewSubtaskTitle] = useState("");
  const subtaskCreation = useRef(null);
  const [attachments, setAttachments] = useState(initialCard.attachments || []);
  const [coverImage, setCoverImage] = useState(initialCard.coverImage || null);
  const [coverImageOptimistic, setCoverImageOptimistic] = useState(null); // For optimistic UI
  // `teamMembers` is the browsable/searchable pool for the "add assignee"
  // dropdown only — it must never be the source of truth for rendering
  // already-assigned chips (a platform-wide user list can be slow, partial,
  // or simply out of sync with who's actually assigned). `assigneeDetailsById`
  // is that source of truth: a merge-only map of every assignee object this
  // component has ever seen fully populated (initial card data, refetches,
  // socket updates, or a fresh pick from the dropdown), keyed by _id. It is
  // never wholesale-replaced, so a slow/partial getUsers() response can only
  // ever add coverage, never regress a chip that already renders correctly.
  const [teamMembers, setTeamMembers] = useState([]);
  const [assigneeDetailsById, setAssigneeDetailsById] = useState(() => {
    const map = {};
    (initialCard.assignees || []).forEach((a) => {
      if (a && typeof a === 'object' && a._id) map[a._id] = a;
    });
    return map;
  });
  const mergeAssigneeDetails = useCallback((list) => {
    if (!Array.isArray(list) || list.length === 0) return;
    setAssigneeDetailsById(prev => {
      let changed = false;
      const next = { ...prev };
      for (const item of list) {
        if (item && typeof item === 'object' && item._id) {
          next[item._id] = { ...next[item._id], ...item };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);
  const [saving, setSaving] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [filteredMembers, setFilteredMembers] = useState([]);
  const [departments, setDepartments] = useState([]);
  const [groupedFilteredMembers, setGroupedFilteredMembers] = useState({});
  const [expandedDepartments, setExpandedDepartments] = useState({});
  const [isDropdownOpen, setIsDropdownOpen] = useState(false);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deletePopup, setDeletePopup] = useState({ isOpen: false, type: null, data: null });
  const [cardDataLoading, setCardDataLoading] = useState(true);
  // Recurring Task States
  const [showRecurringModal, setShowRecurringModal] = useState(false);
  const [existingRecurrence, setExistingRecurrence] = useState(null);
  const [recurrenceLoading, setRecurrenceLoading] = useState(false);
  
  // Archive States
  const [showArchiveConfirmation, setShowArchiveConfirmation] = useState(false);
  const [showRestoreConfirmation, setShowRestoreConfirmation] = useState(false);
  const [isArchiving, setIsArchiving] = useState(false);

  // Unsaved Changes Protection
  const [showUnsavedModal, setShowUnsavedModal] = useState(false);
  const initialValuesRef = useRef(null);
  // Always-current snapshot of editable fields (updated on every render via direct assignment)
  const currentValuesRef = useRef({});

  const setHierarchyActiveItem = useModalHierarchyStore((state) => state.setActiveItem);
  const setHierarchyProject = useModalHierarchyStore((state) => state.setProject);
  const initializeHierarchyTask = useModalHierarchyStore((state) => state.initializeTaskStack);
  const closeHierarchy = useModalHierarchyStore((state) => state.closeAll);
  const hierarchyStackLength = useModalHierarchyStore((state) => state.stack.length);
  const currentProject = useModalHierarchyStore((state) => state.currentProject);

  // Check if user can access billed time based on project client info and user role
  const { canAccessBilledTime, hiddenReason: billedTimeHiddenReason, project: billingProject,
    loading: billedTimeLoading, error: billedTimeError, retry: retryBilling } = useBilledTimeAccess(
    card?.board?._id || card?.board || currentProject?._id
  );

  const labelUpdateRef = React.useRef(onLabelUpdate);
  const managedHierarchyRef = React.useRef(false);
  const modalContentRef = useRef(null);

  // Keep currentValuesRef up to date on every render (no re-render cost — ref assignment)
  currentValuesRef.current = { title, description, priority, status, assignees, dueDate, startDate, labels };

  // Detect unsaved changes
  const { isDirty, dirtyFields } = useUnsavedChanges({
    initialValues: initialValuesRef.current,
    currentValues: currentValuesRef.current,
  });

  useEffect(() => {
    labelUpdateRef.current = onLabelUpdate;
  }, [onLabelUpdate]);

  useEffect(() => {
    if (card?.title && labelUpdateRef.current) {
      labelUpdateRef.current(card.title);
    }
  }, [card?.title]);

  useEffect(() => {
    if (!card?._id || managedHierarchyRef.current) return;
    if (hierarchyStackLength === 0) {
      const projectPayload =
        typeof card?.board === "object" && card.board
          ? card.board
          : card?.board
            ? { _id: card.board, name: "Project" }
            : null;
      initializeHierarchyTask({
        project: projectPayload,
        task: card,
      });
      managedHierarchyRef.current = true;
    }
  }, [card, hierarchyStackLength, initializeHierarchyTask]);

  useEffect(() => {
    return () => {
      if (managedHierarchyRef.current) {
        closeHierarchy();
      }
    };
  }, [closeHierarchy]);

  useEffect(() => {
    if (typeof card?.board === "object" && card.board) {
      setHierarchyProject(card.board);
    }
  }, [card?.board, setHierarchyProject]);

  // Prevent body scroll when modal is open
  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = 'unset';
    };
  }, []);

  // Capture the initial field values once the card data has finished loading.
  // This establishes the "clean" baseline for dirty-state comparison.
  useEffect(() => {
    if (!cardDataLoading && !initialValuesRef.current) {
      initialValuesRef.current = { ...currentValuesRef.current };
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cardDataLoading]);

  /**
   * Helper to normalize time entries from server response
   * CRITICAL: Preserve MongoDB _id for existing entries to maintain ownership integrity
   * The 'id' field is only for React key purposes, never used for backend identification
   */
  const normalizeTimeEntries = (entries, prefix) => {
    return (entries || []).map((entry, idx) => {
      // Use MongoDB _id as the primary identifier if available
      // Only generate a temp ID for truly new entries (which shouldn't happen from server data)
      const mongoId = entry._id ? entry._id.toString() : null;
      return {
        ...entry,
        // Keep MongoDB _id intact for backend operations
        _id: entry._id,
        // 'id' is only for React keys - prefer MongoDB _id
        id: mongoId || `temp-${prefix}-${idx}-${Date.now()}`,
      };
    });
  };

  // Time Tracking States - preserve MongoDB _id for proper backend sync
  const [estimationEntries, setEstimationEntries] = useState(
    normalizeTimeEntries(card.estimationTime, 'estimation')
  );
  const [loggedTime, setLoggedTime] = useState(
    normalizeTimeEntries(card.loggedTime, 'logged')
  );
  const [billedTime, setBilledTime] = useState(
    normalizeTimeEntries(card.billedTime, 'billed')
  );
  const [newEstimationHours, setNewEstimationHours] = useState("");
  const [newEstimationMinutes, setNewEstimationMinutes] = useState("");
  const [newEstimationReason, setNewEstimationReason] = useState("");
  const [newEstimationDate, setNewEstimationDate] = useState("");
  const [newLoggedHours, setNewLoggedHours] = useState("");
  const [newLoggedMinutes, setNewLoggedMinutes] = useState("");
  const [newLoggedDescription, setNewLoggedDescription] = useState("");
  const [newLoggedDate, setNewLoggedDate] = useState("");
  const [manualInterval, setManualInterval] = useState(null);
  const manualSubmission = useRef(null);
  const [savingManualLog, setSavingManualLog] = useState(false);
  const manualTimes = target => manualInterval?.target === target
    ? { startedAt: manualInterval.startedAt, endedAt: manualInterval.endedAt } : {};
  const showManualInterval = (error, target) => {
    if (!['MANUAL_TIME_INTERVAL_REQUIRED', 'MANUAL_TIME_OVERLAP'].includes(error.code)) return false;
    setManualInterval(previous => ({ ...(previous?.target === target ? previous : {}), target,
      trackedMinutes: error.data?.trackedMinutes ?? previous?.trackedMinutes, message: error.message }));
    return true;
  };

  const [newBilledHours, setNewBilledHours] = useState("");
  const [newBilledMinutes, setNewBilledMinutes] = useState("");
  const [newBilledDescription, setNewBilledDescription] = useState("");
  const [newBilledDate, setNewBilledDate] = useState("");
  const [editingEstimation, setEditingEstimation] = useState(null);
  const [editingLogged, setEditingLogged] = useState(null);
  const [editingBilled, setEditingBilled] = useState(null);
  const [editEstimationHours, setEditEstimationHours] = useState("");
  const [editEstimationMinutes, setEditEstimationMinutes] = useState("");
  const [editEstimationReason, setEditEstimationReason] = useState("");
  const [editEstimationDate, setEditEstimationDate] = useState("");
  const [editLoggedHours, setEditLoggedHours] = useState("");
  const [editLoggedMinutes, setEditLoggedMinutes] = useState("");
  const [editLoggedDescription, setEditLoggedDescription] = useState("");
  const [editLoggedDate, setEditLoggedDate] = useState("");
  const [editBilledHours, setEditBilledHours] = useState("");
  const [editBilledMinutes, setEditBilledMinutes] = useState("");
  const [editBilledDescription, setEditBilledDescription] = useState("");
  const [editBilledDate, setEditBilledDate] = useState("");

  // Helper to get today's date in YYYY-MM-DD format
  const getTodayDate = () => new Date().toISOString().split('T')[0];

  /**
   * Calculate total time for a user on a specific date from time entries
   * Returns total minutes for that user on that date
   */
  const calculateUserTimeForDate = (entries, userId, dateString, currentEntryId = null) => {
    const targetDate = dateString || getTodayDate();
    let totalMinutes = 0;

    entries.forEach(entry => {
      // Skip the current entry being edited (if editing)
      if (currentEntryId && (entry._id === currentEntryId || entry.id === currentEntryId)) {
        return;
      }

      // Get entry user ID
      const entryUserId = typeof entry.user === 'object' ? (entry.user._id || entry.user.id) : entry.user;
      
      // Get entry date (normalize to YYYY-MM-DD)
      const entryDate = entry.date ? new Date(entry.date).toISOString().split('T')[0] : getTodayDate();

      // Check if same user and same date
      if (entryUserId === userId && entryDate === targetDate) {
        const hours = parseInt(entry.hours || 0);
        const minutes = parseInt(entry.minutes || 0);
        totalMinutes += (hours * 60) + minutes;
      }
    });

    return totalMinutes;
  };

  /**
   * Check if the current user owns a time entry
   * Only owners can edit or delete their own entries
   * @param {Object} entry - The time entry to check
   * @returns {boolean} - True if current user owns the entry
   */
  const userOwnsTimeEntry = useCallback((entry) => {
    if (!entry || !user) return false;
    
    // Get the entry's user ID
    let entryUserId = null;
    if (entry.user) {
      if (typeof entry.user === 'object' && entry.user._id) {
        entryUserId = entry.user._id.toString();
      } else if (typeof entry.user === 'string') {
        entryUserId = entry.user;
      } else if (entry.user.id) {
        entryUserId = entry.user.id.toString();
      }
    }
    
    // Get current user ID
    const currentUserId = (user._id || user.id || '').toString();
    
    return entryUserId === currentUserId;
  }, [user]);

  /**
   * Validate if adding new time would exceed 24h limit for user on that date
   * Returns error message or null if valid
   */
  const validateTimeLimit = (entries, newHours, newMinutes, dateString, entryType) => {
    const hours = parseInt(newHours || 0);
    const minutes = parseInt(newMinutes || 0);
    const newTimeMinutes = (hours * 60) + minutes;

    if (newTimeMinutes === 0) {
      return null; // No time entered yet, no validation needed
    }

    const existingMinutes = calculateUserTimeForDate(entries, user._id, dateString);
    const totalMinutes = existingMinutes + newTimeMinutes;
    const maxMinutes = 24 * 60; // 24 hours in minutes

    if (totalMinutes > maxMinutes) {
      const existingHours = Math.floor(existingMinutes / 60);
      const existingMins = existingMinutes % 60;
      const remainingMinutes = maxMinutes - existingMinutes;
      const remainingHours = Math.floor(remainingMinutes / 60);
      const remainingMins = remainingMinutes % 60;
      
      return `Total time for ${dateString || 'today'} cannot exceed 24 hours. You have already logged ${existingHours}h ${existingMins}m. Maximum you can add: ${remainingHours}h ${remainingMins}m.`;
    }

    return null;
  };

  // Validation error states
  const estimationValidationError = useMemo(() => 
    validateTimeLimit(estimationEntries, newEstimationHours, newEstimationMinutes, newEstimationDate, 'estimation'),
    [estimationEntries, newEstimationHours, newEstimationMinutes, newEstimationDate, user._id]
  );

  const loggedValidationError = useMemo(() => 
    validateTimeLimit(loggedTime, newLoggedHours, newLoggedMinutes, newLoggedDate, 'logged'),
    [loggedTime, newLoggedHours, newLoggedMinutes, newLoggedDate, user._id]
  );

  const billedValidationError = useMemo(() => 
    validateTimeLimit(billedTime, newBilledHours, newBilledMinutes, newBilledDate, 'billed'),
    [billedTime, newBilledHours, newBilledMinutes, newBilledDate, user._id]
  );

  useEffect(() => {
    const id = notificationLocation.state?.commentId;
    if (!id || notificationLocation.state?.highlightEntity !== card._id) return;
    setActiveTab('comments');
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById('flowtask-comment-' + id);
      if (target) { target.scrollIntoView({ block: 'center' }); target.focus({ preventScroll: true }); }
    });
    return () => cancelAnimationFrame(frame);
  }, [notificationLocation.key, notificationLocation.state, card._id, comments]);

  // Check if card has a real database ID (not temporary)
  const isRealCard = card._id && !card._id.toString().startsWith('temp-');

  useEffect(() => {
    // Only load data if card has a real database ID
    if (!isRealCard) {
      setCardDataLoading(false);
      return;
    }

    let disposed = false, refreshVersion = 0;
    let serverFields = { ...currentValuesRef.current };
    const applyEditableFields = updates => {
      const next = {};
      for (const field of ['title', 'description', 'priority', 'status', 'labels']) {
        if (updates[field] !== undefined && (field !== 'labels' || updates.labels.length === 0 || typeof updates.labels[0] === 'object')) next[field] = updates[field] ?? (field === 'labels' ? [] : '');
      }
      if (updates.assignees !== undefined) next.assignees = (updates.assignees || []).map(a => typeof a === 'object' ? a._id : a).filter(Boolean);
      for (const field of ['dueDate', 'startDate']) if (updates[field] !== undefined) next[field] = updates[field] ? new Date(updates[field]).toISOString().split('T')[0] : '';
      const setters = { title: setTitle, description: setDescription, priority: setPriority, status: setStatus, labels: setLabels, assignees: setAssignees, dueDate: setDueDate, startDate: setStartDate };
      for (const [field, value] of Object.entries(next)) {
        // A remote refresh advances untouched fields and preserves local drafts.
        if (JSON.stringify(currentValuesRef.current[field]) === JSON.stringify(serverFields[field])) {
          setters[field](value);
          if (initialValuesRef.current) initialValuesRef.current[field] = value;
        }
        serverFields[field] = value;
      }
    };

    // Load fresh card data from server when modal opens
    const loadFreshCardData = async (foreground = true) => {
      const version = ++refreshVersion;
      if (foreground) setCardDataLoading(true);
      try {
        const freshCard = await useWorkflowStore.getState().getFreshCard(card._id);
        if (disposed || version !== refreshVersion) return;
        if (freshCard) {
          applyEditableFields(freshCard);
          mergeAssigneeDetails((freshCard.assignees || []).filter(a => typeof a === 'object' && a._id));
          setEstimationEntries((freshCard.estimationTime || []).map((entry, idx) => {
            const id = String(entry.id || entry._id || `estimation-${idx}`).trim() || `estimation-${idx}`;
            return { ...entry, id };
          }));
          setLoggedTime((freshCard.loggedTime || []).map((entry, idx) => {
            const id = String(entry.id || entry._id || `logged-${idx}`).trim() || `logged-${idx}`;
            return { ...entry, id };
          }));
          setBilledTime((freshCard.billedTime || []).map((entry, idx) => {
            const id = String(entry.id || entry._id || `billed-${idx}`).trim() || `billed-${idx}`;
            return { ...entry, id };
          }));
          setAttachments(freshCard.attachments || []);
          setCoverImage(freshCard.coverImage || null);
          setCoverImageOptimistic(null); // Clear optimistic state when fresh data loaded
          setHierarchyActiveItem("task", freshCard);
        } else if (card) {
          setHierarchyActiveItem("task", card);
        }
      } catch (error) {
        console.error("Error loading fresh card data:", error);
        if (!disposed && version === refreshVersion && [403, 404].includes(responseStatus(error))) {
          commentService.invalidateCache('card', card._id);
          onClose();
        }
      } finally {
        if (!disposed && version === refreshVersion) setCardDataLoading(false);
      }
    };

    // Load existing recurrence data
    const loadRecurrence = async () => {
      if (!card?._id) return;
      setRecurrenceLoading(true);
      try {
        const response = await Database.getRecurrenceByCard(card._id);
        setExistingRecurrence(response.data || null);
      } catch (error) {
        console.error("Error loading recurrence:", error);
        setExistingRecurrence(null);
      } finally {
        setRecurrenceLoading(false);
      }
    };

    loadFreshCardData();
    loadComments();
    loadActivities();
    loadTeamMembers();
    loadDepartments();
    loadProjectName();
    loadAvailableStatuses();
    loadRecurrence();

    // Setup real-time update listeners
      const handleCardUpdate = (event) => {
      const { cardId, updates, reloadLoggedTime } = event.detail;
      if (String(cardId) === String(card._id)) {
        if (reloadLoggedTime) { loadFreshCardData(); return; }
        applyEditableFields(updates);
        mergeAssigneeDetails((updates.assignees || []).filter(a => typeof a === 'object' && a._id));

        // Helper to ensure IDs for React keys
        const mapWithId = (entries, prefix) => (entries || []).map((entry, idx) => {
             // Prefer _id, fallback to existing id, then temp
             const id = entry._id ? String(entry._id) : (entry.id || `${prefix}-${idx}-${Date.now()}`);
             return { ...entry, id };
        });

        if (updates.estimationTime) {
          setEstimationEntries(mapWithId(updates.estimationTime, 'estimation'));
        }
        if (updates.loggedTime) {
          setLoggedTime(mapWithId(updates.loggedTime, 'logged'));
        }
        if (updates.billedTime) {
          setBilledTime(mapWithId(updates.billedTime, 'billed'));
        }
        if (updates.attachments) setAttachments(updates.attachments);
      }
    };

    // Note: Comment events (socket-comment-added, updated, deleted) are handled by
    // commentService subscription in the next useEffect block. We don't add those
    // listeners here to avoid duplicate comments.

    const handleActivityAdded = (event) => {
      const { cardId, activity } = event.detail;
      if (cardId === card._id) {
        setActivities(prev => [activity, ...prev]);
      }
    };

    const handleCardCoverUpdate = (event) => {
      const { cardId, coverImage, coverAttachment } = event.detail || {};
      // Use coverImage if provided, fallback to coverAttachment (backend sends coverAttachment)
      const coverData = coverImage || coverAttachment;
      if (cardId === card._id && coverData !== undefined) {
        setCoverImage(coverData);
      }
    };

    // Subscribe to events
    const recoverDetails = event => {
      const plan = cardRefreshPlan(event.detail, { workspaceId: localStorage.getItem('workspaceId'), boardId: card.board?._id || card.board, cardId: card._id });
      if (!plan || disposed) return;
      if (plan.card) void loadFreshCardData(false);
      if (plan.comments) { if (event.detail?.recovery || event.detail?.reauthorizeTasks || !event.detail?.types) commentService.invalidateCache('card', card._id); void loadComments(); }
      if (plan.activities) void loadActivities();
      if (plan.lists) void loadAvailableStatuses();
      if (plan.project) void loadProjectName();
    };
    const departmentEvents = ['socket-member-departments-updated'];
    let assignmentRefresh;
    const refreshAssignments = () => {
      clearTimeout(assignmentRefresh);
      assignmentRefresh = setTimeout(() => { void loadFreshCardData(false); void loadTeamMembers(); }, 100);
    };
    for (const event of departmentEvents) window.addEventListener(event, refreshAssignments);
    window.addEventListener('flowtask:data-invalidated', recoverDetails);
    window.addEventListener('socket-card-updated', handleCardUpdate);
    window.addEventListener('socket-card-cover-updated', handleCardCoverUpdate);
    window.addEventListener('socket-activity-added', handleActivityAdded);

    // Cleanup
    return () => {
      disposed = true; refreshVersion++;
      clearTimeout(assignmentRefresh);
      for (const event of departmentEvents) window.removeEventListener(event, refreshAssignments);
      window.removeEventListener('flowtask:data-invalidated', recoverDetails);
      window.removeEventListener('socket-card-updated', handleCardUpdate);
      window.removeEventListener('socket-card-cover-updated', handleCardCoverUpdate);
      window.removeEventListener('socket-activity-added', handleActivityAdded);
    };
  }, [card._id, isRealCard]);

  // Subscribe to comment service updates for real-time UI synchronization
  useEffect(() => {
    const cardId = card.id || card._id;
    if (!cardId) return;

    // Subscribe to comment updates from the service
    const unsubscribe = commentService.onCommentsUpdated('card', cardId, (updatedComments, error) => {
      if (error) {
        console.error("Error updating comments:", error);
      } else {
        setComments(updatedComments);
      }
    });

    return () => {
      unsubscribe();
    };
  }, [card._id, card.id]);

  useEffect(() => {
    if (card?._id) {
      fetchSubtasks();
    }
  }, [card?._id]);

  useEffect(() => {
    const hierarchyHandler = (event) => {
      const { taskId, subtasks: incoming } = event.detail || {};
      if (!taskId || taskId !== (card?._id || card?.id)) return;
      if (Array.isArray(incoming)) {
        setSubtasks(incoming);
      } else {
        fetchSubtasks();
      }
    };

    const coverUpdateHandler = (event) => {
      const { subtaskId, coverImage, coverAttachment } = event.detail || {};
      if (!subtaskId) return;
      
      // Use coverImage if provided, fallback to coverAttachment
      const coverData = coverImage || coverAttachment;
      if (coverData === undefined) return;
      
      setSubtasks(prev => prev.map(item => 
        item._id === subtaskId 
          ? { ...item, coverImage: coverData } 
          : item
      ));
    };

    const handleLocalEntityUpdate = (event) => {
      const { entityType, entityId, updates } = event.detail || {};
      
      // 1. Update Subtasks in list
      if (entityType === 'subtask' && updates.coverImage) {
        setSubtasks(prev => prev.map(item => 
          item._id === entityId
            ? { ...item, coverImage: updates.coverImage }
            : item
        ));
      }
      
      // 2. Update Card Self (if not handled by socket-card-cover-updated or if this is faster)
      // Note: card cover is also handled in handleCardCoverUpdate via socket, but this is instant.
      if (entityType === 'card' && (entityId === card._id || entityId === card.id) && updates.coverImage) {
        setCoverImage(updates.coverImage);
      }
    };

    window.addEventListener('socket-subtask-hierarchy', hierarchyHandler);
    window.addEventListener('socket-subtask-cover-updated', coverUpdateHandler);
    window.addEventListener('local-entity-update', handleLocalEntityUpdate);
    
    return () => {
      window.removeEventListener('socket-subtask-hierarchy', hierarchyHandler);
      window.removeEventListener('socket-subtask-cover-updated', coverUpdateHandler);
      window.removeEventListener('local-entity-update', handleLocalEntityUpdate);
    };
  }, [card?._id]);

  // Filter members based on search query and group by department
  useEffect(() => {
    const groupMembers = (members) => {
      const grouped = {};

      const resolveMemberDepartments = (member) => {
        const found = [];
        const rawDept = member.department || member.departments;
        const depts = Array.isArray(rawDept) ? rawDept : (rawDept ? [rawDept] : []);

        for (const d of depts) {
          if (d && typeof d === 'object' && d.name && d.name !== 'Unassigned') {
            found.push({ _id: String(d._id || d.id), name: d.name });
          } else if (typeof d === 'string') {
            const match = (departments || []).find(dept => String(dept._id) === String(d));
            if (match?.name) {
              found.push({ _id: String(match._id), name: match.name });
            }
          }
        }

        const unique = [];
        const seen = new Set();
        for (const item of found) {
          if (item._id && !seen.has(item._id)) {
            seen.add(item._id);
            unique.push(item);
          }
        }
        return unique;
      };

      members.forEach((member) => {
        const memberDepts = resolveMemberDepartments(member);

        if (memberDepts.length === 0) {
          const unassignedId = 'Unassigned';
          if (!grouped[unassignedId]) {
            grouped[unassignedId] = {
              department: { _id: unassignedId, name: 'Unassigned' },
              members: [],
            };
          }
          grouped[unassignedId].members.push(member);
        } else {
          memberDepts.forEach((dept) => {
            const deptId = dept._id;
            if (!grouped[deptId]) {
              grouped[deptId] = {
                department: { _id: deptId, name: dept.name },
                members: [],
              };
            }
            if (!grouped[deptId].members.some(m => String(m._id) === String(member._id))) {
              grouped[deptId].members.push(member);
            }
          });
        }
      });
      return grouped;
    };

    if (isDropdownOpen) {
      let membersToList = teamMembers;

      if (searchQuery.length > 0) {
        membersToList = teamMembers.filter(
          (member) =>
            member.name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
            member.email?.toLowerCase().includes(searchQuery.toLowerCase())
        );
      }

      const grouped = groupMembers(membersToList);
      setGroupedFilteredMembers(grouped);

      const initialExpanded = {};
      Object.keys(grouped).forEach((deptId) => {
        initialExpanded[deptId] = true;
      });
      setExpandedDepartments(initialExpanded);
    } else {
      setGroupedFilteredMembers({});
    }
  }, [searchQuery, teamMembers, isDropdownOpen, departments]);

  // Memoized member selection handlers
  const handleSelectMember = useCallback((memberId) => {
    if (!memberId) return;
    if (!assignees.includes(memberId)) {
      setAssignees(prev => [...prev, memberId]);
      const member = teamMembers.find(m => m._id === memberId);
      if (member) mergeAssigneeDetails([member]);
      setSearchQuery("");
    }
  }, [assignees, teamMembers, mergeAssigneeDetails]);

  const handleRemoveAssignee = useCallback((memberId) => {
    setAssignees(prev => prev.filter(id => id !== memberId));
  }, []);

  const toggleDepartment = useCallback((deptId) => {
    setExpandedDepartments(prev => ({
      ...prev,
      [deptId]: !prev[deptId]
    }));
  }, []);

  const loadProjectName = async () => {
    const boardId = card.board?._id || card.board;
    if (!boardId) {
      setHierarchyProject({ _id: null, name: "Project" });
      return;
    }
    // Optimistic fallback: if card.board already has a name, initialize hierarchy immediately
    if (typeof card.board === 'object' && card.board?.name) {
      setHierarchyProject(card.board);
    }
    try {
      const response = await Database.getProject(boardId);
      const projectData = response.data;
      const fallbackName = projectData?.name || (typeof card.board === 'object' ? card.board?.name : null) || "Unknown Project";
      setHierarchyProject(projectData || { _id: boardId, name: fallbackName });
    } catch (error) {
      console.warn("Could not fetch full project details, using card board fallback:", error?.message);
      const fallbackName = (typeof card.board === 'object' ? card.board?.name : null) || "Project";
      setHierarchyProject({ _id: boardId, name: fallbackName });
    }
  };

  // Image upload helpers for editors
  const uploadImageForDescription = async (formData) => {
    try {
      const res = await Database.uploadImage(card._id || card.id, formData, 'card-image', true);
      return res.url;
    } catch (err) {
      console.error('Error uploading description image:', err);
      toast.error('Failed to upload image');
      throw err;
    }
  };

  const uploadImageForComment = async (formData) => {
    try {
      const res = await Database.uploadImage(card._id || card.id, formData, 'comment-image', false);
      return res.url;
    } catch (err) {
      console.error('Error uploading comment image:', err);
      toast.error('Failed to upload image');
      throw err;
    }
  };

  const loadAvailableStatuses = async () => {
    try {
      const boardId = card.board?._id || card.board;
      if (boardId) {
        const response = await Database.getLists(boardId);
        const statuses = response.data.map(list => ({
          value: list.title.toLowerCase().replace(/\s+/g, '-'),
          label: list.title
        }));
        setAvailableStatuses(statuses);
      }
    } catch (error) {
      console.error("Error loading available statuses:", error);
      // Fallback to default statuses
      setAvailableStatuses([
        { value: 'todo', label: 'To-Do' },
        { value: 'in-progress', label: 'In Progress' },
        { value: 'review', label: 'Review' },
        { value: 'done', label: 'Done' }
      ]);
    }
  };

  const loadComments = async () => {
    const cardId = card.id || card._id;
    if (!cardId) return;
    try {
      const cardComments = await commentService.fetchComments('card', cardId);
      setComments(cardComments);
    } catch (error) {
      console.error("Error loading comments:", error);
    }
  };

  const loadActivities = async () => {
    const cardId = card.id || card._id;
    if (!cardId) return;
    setActivitiesLoading(true);
    try {
      const response = await Database.getCardActivity(cardId, 100, 1);
      setActivities(response.data || []);
    } catch (error) {
      console.error("Error loading activities:", error);
      setActivities([]);
    } finally {
      setActivitiesLoading(false);
    }
  };

  const loadTeamMembers = async () => {
    try {
      const users = await Database.getUsers();
      setTeamMembers(users.data || []);
      // Defense-in-depth only — assigneeDetailsById is already kept current
      // from the card's own fetch/socket updates; this just covers the
      // (normally impossible) case where a real assignee was somehow never
      // included in either. Bounded to current assignees so this doesn't
      // grow into a full-roster cache.
      mergeAssigneeDetails((users.data || []).filter(u => assignees.includes(u._id)));
    } catch (error) {
      console.error("Error loading team members:", error);
      setTeamMembers([]);
    }
  };

  const loadDepartments = async () => {
    try {
      const response = await useDepartmentStore.getState().loadDepartments();
      setDepartments(response || []);
    } catch (error) {
      console.error("Error loading departments:", error);
      setDepartments([]);
    }
  };

  const normalizeTime = (hours, minutes) => {
    const totalMinutes = parseInt(hours || 0) * 60 + parseInt(minutes || 0);
    return {
      hours: Math.floor(totalMinutes / 60),
      minutes: totalMinutes % 60,
    };
  };

  /**
   * Time tracking entry handlers
   * CRITICAL: New entries must NOT have _id field - this tells the backend it's a new entry
   * The backend will:
   * 1. Assign req.user.id as the owner for entries without _id
   * 2. Preserve the original user for entries WITH _id
   */
  const handleAddEstimation = useCallback(async () => {
    // Check validation error first
    if (estimationValidationError) {
      toast.error(estimationValidationError);
      return;
    }

    const hours = parseInt(newEstimationHours || 0);
    const minutes = parseInt(newEstimationMinutes || 0);

    if ((hours === 0 && minutes === 0) || !newEstimationReason.trim()) {
      toast.error("Please enter a valid estimation time and reason.");
      return;
    }

    // Use selected date or default to today
    const selectedDate = newEstimationDate || getTodayDate();
    const dateObj = new Date(selectedDate + 'T12:00:00.000Z');

    const normalized = normalizeTime(hours, minutes);
    const cardId = card._id || card.id;
    
    try {
      const response = await Database.addCardTimeEntry(cardId, 'estimation', {
        hours: normalized.hours,
        minutes: normalized.minutes,
        reason: newEstimationReason,
        date: dateObj.toISOString()
      });

      setNewEstimationHours("");
      setNewEstimationMinutes("");
      setNewEstimationReason("");
      setNewEstimationDate("");
      toast.success("Estimation added successfully!");
    } catch (error) {
      console.error("Error adding estimation:", error);
      toast.error("Failed to add estimation: " + error.message);
    }
  }, [newEstimationHours, newEstimationMinutes, newEstimationReason, newEstimationDate, estimationValidationError, card]);

  const handleAddLoggedTime = useCallback(async () => {
    if (manualSubmission.current?.busy) return;
    // Check validation error first
    if (loggedValidationError) {
      toast.error(loggedValidationError);
      return;
    }

    const hours = parseInt(newLoggedHours || 0);
    const minutes = parseInt(newLoggedMinutes || 0);

    if ((hours === 0 && minutes === 0) || !newLoggedDescription.trim()) {
      toast.error("Please enter valid time and a description.");
      return;
    }

    const selectedDate = newLoggedDate || getTodayDate();
    const dateObj = new Date(selectedDate + 'T12:00:00.000Z');

    const normalized = normalizeTime(hours, minutes);
    const cardId = card._id || card.id;
    
    const entry = { hours: normalized.hours, minutes: normalized.minutes, description: newLoggedDescription,
      date: dateObj.toISOString(), dateKey: selectedDate, ...manualTimes('new') };
    const signature = JSON.stringify([cardId, entry]);
    const operationId = manualSubmission.current?.signature === signature
      ? manualSubmission.current.operationId : crypto.randomUUID();
    manualSubmission.current = { signature, operationId, busy: true };
    setSavingManualLog(true);
    try {
      const response = await Database.addCardTimeEntry(cardId, 'logged', { ...entry, operationId });
      setLoggedTime(previous => previous.some(row => String(row._id) === String(response.data._id))
        ? previous : [...previous, { ...response.data, id: String(response.data._id) }]);
      manualSubmission.current = null;
      setManualInterval(null);
      setNewLoggedHours("");
      setNewLoggedMinutes("");
      setNewLoggedDescription("");
      setNewLoggedDate("");
      toast.success("Time logged successfully!");
    } catch (error) {
      console.error("Error logging time:", error);
      if (!showManualInterval(error, 'new')) toast.error("Failed to log time: " + error.message);
    } finally {
      if (manualSubmission.current) manualSubmission.current.busy = false;
      setSavingManualLog(false);
    }
  }, [newLoggedHours, newLoggedMinutes, newLoggedDescription, newLoggedDate, loggedValidationError, card, manualInterval]);

  const handleAddBilledTime = useCallback(async () => {
    // Check validation error first
    if (billedValidationError) {
      toast.error(billedValidationError);
      return;
    }

    const hours = parseInt(newBilledHours || 0);
    const minutes = parseInt(newBilledMinutes || 0);

    if ((hours === 0 && minutes === 0) || !newBilledDescription.trim()) {
      toast.error("Please enter valid time and a description.");
      return;
    }

    const selectedDate = newBilledDate || getTodayDate();
    const dateObj = new Date(selectedDate + 'T12:00:00.000Z');

    const normalized = normalizeTime(hours, minutes);
    const cardId = card._id || card.id;
    
    try {
      const response = await Database.addCardTimeEntry(cardId, 'billed', {
        hours: normalized.hours,
        minutes: normalized.minutes,
        description: newBilledDescription,
        date: dateObj.toISOString()
      });

      setNewBilledHours("");
      setNewBilledMinutes("");
      setNewBilledDescription("");
      setNewBilledDate("");
      toast.success("Billed time added successfully!");
    } catch (error) {
      console.error("Error adding billed time:", error);
      toast.error("Failed to add billed time: " + error.message);
    }
  }, [newBilledHours, newBilledMinutes, newBilledDescription, newBilledDate, billedValidationError, card]);


  const startEditingEstimation = useCallback((entry) => {
    // Ownership check - only allow editing own entries
    if (!userOwnsTimeEntry(entry)) {
      toast.error("You can only edit your own time entries");
      return;
    }
    setEditingEstimation(entry.id);
    setEditEstimationHours(entry.hours.toString());
    setEditEstimationMinutes(entry.minutes.toString());
    setEditEstimationReason(entry.reason);
    // Set date in YYYY-MM-DD format
    const entryDate = entry.date ? new Date(entry.date).toISOString().split('T')[0] : getTodayDate();
    setEditEstimationDate(entryDate);
  }, [userOwnsTimeEntry]);

  const startEditingLogged = useCallback((entry) => {
    // Ownership check - only allow editing own entries
    if (!userOwnsTimeEntry(entry)) {
      toast.error("You can only edit your own time entries");
      return;
    }
    setEditingLogged(entry.id);
    setEditLoggedHours(entry.hours.toString());
    setEditLoggedMinutes(entry.minutes.toString());
    setEditLoggedDescription(entry.description);
    // Set date in YYYY-MM-DD format
    const entryDate = entry.workDateKey || (entry.date ? new Date(entry.date).toISOString().split('T')[0] : getTodayDate());
    setEditLoggedDate(entryDate);
  }, [userOwnsTimeEntry]);

  const saveEstimationEdit = useCallback(async (id) => {
    const hours = parseInt(editEstimationHours || 0);
    const minutes = parseInt(editEstimationMinutes || 0);

    if ((hours === 0 && minutes === 0) || !editEstimationReason.trim()) {
      toast.error("Please enter a valid estimation time and reason.");
      return;
    }

    const normalized = normalizeTime(hours, minutes);
    const cardId = card._id || card.id;
    
    try {
      // Find entry to get real _id
      const entry = estimationEntries.find(e => e.id === id);
      if (!entry) throw new Error("Entry not found");
      const entryId = entry._id || entry.id;

      // Prepare date for backend
      const selectedDate = editEstimationDate || getTodayDate();
      const dateObj = new Date(selectedDate + 'T12:00:00.000Z');

      await Database.updateCardTimeEntry(cardId, entryId, 'estimation', {
        hours: normalized.hours,
        minutes: normalized.minutes,
        reason: editEstimationReason,
        date: dateObj.toISOString()
      });

      setEstimationEntries(prev =>
        prev.map((entry) =>
          entry.id === id
            ? {
                ...entry,
                hours: normalized.hours,
                minutes: normalized.minutes,
                reason: editEstimationReason,
                date: dateObj.toISOString()
              }
            : entry
        )
      );
      setEditingEstimation(null);
      setEditEstimationHours("");
      setEditEstimationMinutes("");
      setEditEstimationReason("");
      setEditEstimationDate("");
      toast.success("Estimation updated successfully!");
    } catch (error) {
      console.error("Error updating estimation:", error);
      toast.error("Failed to update: " + error.message);
    }
  }, [editEstimationHours, editEstimationMinutes, editEstimationReason, editEstimationDate, card, estimationEntries]);

  const saveLoggedEdit = useCallback(async (id) => {
    const hours = parseInt(editLoggedHours || 0);
    const minutes = parseInt(editLoggedMinutes || 0);

    if ((hours === 0 && minutes === 0) || !editLoggedDescription.trim()) {
      toast.error("Please enter valid time and a description.");
      return;
    }

    const normalized = normalizeTime(hours, minutes);
    const cardId = card._id || card.id;

    try {
       const entry = loggedTime.find(e => e.id === id);
       if (!entry) throw new Error("Entry not found");
       const entryId = entry._id || entry.id;

       // Prepare date for backend
       const selectedDate = editLoggedDate || getTodayDate();
       const dateObj = new Date(selectedDate + 'T12:00:00.000Z');

       const response = await Database.updateCardTimeEntry(cardId, entryId, 'logged', {
         hours: normalized.hours,
         minutes: normalized.minutes,
         description: editLoggedDescription,
         date: dateObj.toISOString(), dateKey: selectedDate, ...manualTimes(id)
       });

        setLoggedTime(prev =>
          prev.map((entry) =>
            entry.id === id
              ? {
                  ...entry, ...response.data
                }
              : entry
          )
        );
        setEditingLogged(null);
        setManualInterval(null);
        setEditLoggedHours("");
        setEditLoggedMinutes("");
        setEditLoggedDescription("");
        setEditLoggedDate("");
        toast.success("Logged time updated successfully!");
    } catch (error) {
       console.error("Error updating logged time:", error);
       if (!showManualInterval(error, id)) toast.error("Failed to update: " + error.message);
    }
  }, [editLoggedHours, editLoggedMinutes, editLoggedDescription, editLoggedDate, card, loggedTime, manualInterval]);

  const cancelEstimationEdit = useCallback(() => {
    setEditingEstimation(null);
    setEditEstimationHours("");
    setEditEstimationMinutes("");
    setEditEstimationReason("");
    setEditEstimationDate("");
  }, []);

  const cancelLoggedEdit = useCallback(() => {
    setEditingLogged(null);
    setEditLoggedHours("");
    setEditLoggedMinutes("");
    setEditLoggedDescription("");
    setEditLoggedDate("");
  }, []);

  const startEditingBilled = useCallback((entry) => {
    // Ownership check - only allow editing own entries
    if (!userOwnsTimeEntry(entry)) {
      toast.error("You can only edit your own time entries");
      return;
    }
    setEditingBilled(entry.id);
    setEditBilledHours(entry.hours.toString());
    setEditBilledMinutes(entry.minutes.toString());
    setEditBilledDescription(entry.description);
    // Set date in YYYY-MM-DD format
    const entryDate = entry.date ? new Date(entry.date).toISOString().split('T')[0] : getTodayDate();
    setEditBilledDate(entryDate);
  }, [userOwnsTimeEntry]);

  const saveBilledEdit = useCallback(async (id) => {
    const hours = parseInt(editBilledHours || 0);
    const minutes = parseInt(editBilledMinutes || 0);

    if ((hours === 0 && minutes === 0) || !editBilledDescription.trim()) {
      toast.error("Please enter valid time and a description.");
      return;
    }

    const normalized = normalizeTime(hours, minutes);
    const cardId = card._id || card.id;

    try {
       const entry = billedTime.find(e => e.id === id);
       if (!entry) throw new Error("Entry not found");
       const entryId = entry._id || entry.id;

       // Prepare date for backend
       const selectedDate = editBilledDate || getTodayDate();
       const dateObj = new Date(selectedDate + 'T12:00:00.000Z');

       await Database.updateCardTimeEntry(cardId, entryId, 'billed', {
         hours: normalized.hours,
         minutes: normalized.minutes,
         description: editBilledDescription,
         date: dateObj.toISOString()
       });

        setBilledTime(prev =>
          prev.map((entry) =>
            entry.id === id
              ? {
                  ...entry,
                  hours: normalized.hours,
                  minutes: normalized.minutes,
                  description: editBilledDescription,
                  date: dateObj.toISOString()
                }
              : entry
          )
        );
        setEditingBilled(null);
        setEditBilledHours("");
        setEditBilledMinutes("");
        setEditBilledDescription("");
        setEditBilledDate("");
        toast.success("Billed time updated successfully!");
    } catch (error) {
       console.error("Error updating billed time:", error);
       toast.error("Failed to update: " + error.message);
    }
  }, [editBilledHours, editBilledMinutes, editBilledDescription, editBilledDate, card, billedTime]);

  const cancelBilledEdit = useCallback(() => {
    setEditingBilled(null);
    setEditBilledHours("");
    setEditBilledMinutes("");
    setEditBilledDescription("");
  }, []);

  // Memoized delete handlers for time tracking entries with ownership validation
  const confirmDeleteEstimation = useCallback(async (id) => {
    // Find the entry and check ownership
    const entry = estimationEntries.find(e => e.id === id || e._id === id);
    if (entry && !userOwnsTimeEntry(entry)) {
      toast.error("You can only delete your own time entries");
      return;
    }
    const cardId = card._id || card.id;
    try {
        const entryId = entry._id || entry.id;
        await Database.deleteCardTimeEntry(cardId, entryId, 'estimation');
        setEstimationEntries(prev => prev.filter((entry) => entry.id !== id && entry._id !== id));
        toast.info("Estimation entry removed");
    } catch (error) {
        console.error("Error deleting estimation:", error);
        toast.error("Failed to delete estimation");
    }
  }, [estimationEntries, userOwnsTimeEntry, card]);

  const confirmDeleteLoggedTime = useCallback(async (id) => {
    // Find the entry and check ownership
    const entry = loggedTime.find(e => e.id === id || e._id === id);
    if (entry && !userOwnsTimeEntry(entry)) {
      toast.error("You can only delete your own time entries");
      return;
    }
    const cardId = card._id || card.id;
    try {
        const entryId = entry._id || entry.id;
        await Database.deleteCardTimeEntry(cardId, entryId, 'logged');
        setLoggedTime(prev => prev.filter((entry) => entry.id !== id && entry._id !== id));
        toast.info("Time entry removed");
    } catch (error) {
        console.error("Error deleting time:", error);
        toast.error("Failed to delete time entry");
    }
  }, [loggedTime, userOwnsTimeEntry, card]);

  const confirmDeleteBilledTime = useCallback(async (id) => {
    // Find the entry and check ownership
    const entry = billedTime.find(e => e.id === id || e._id === id);
    if (entry && !userOwnsTimeEntry(entry)) {
      toast.error("You can only delete your own time entries");
      return;
    }
    const cardId = card._id || card.id;
    try {
        const entryId = entry._id || entry.id;
        await Database.deleteCardTimeEntry(cardId, entryId, 'billed');
        setBilledTime(prev => prev.filter((entry) => entry.id !== id && entry._id !== id));
        toast.info("Billed time entry removed");
    } catch (error) {
        console.error("Error deleting billed time:", error);
        toast.error("Failed to delete billed time");
    }
  }, [billedTime, userOwnsTimeEntry, card]);

  /**
   * Guard-aware close: shows the UnsavedChangesModal if there are pending edits,
   * otherwise closes the modal immediately.
   */
  const handleRequestClose = useCallback(() => {
    if (isDirty) {
      setShowUnsavedModal(true);
    } else {
      onClose();
    }
  }, [isDirty, onClose]);

  // ESC key closes (with dirty guard)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !showUnsavedModal) {
        e.preventDefault();
        handleRequestClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [handleRequestClose, showUnsavedModal]);

  const handleSave = async () => {
    const cardId = card._id || card.id;
    if (!cardId) {
      toast.error("Invalid card ID");
      return;
    }

    // Optimistic Save: Close immediately, show success, then background sync
    try {
      // Convert labels to IDs for backend, but keep full objects for optimistic update
      const labelIds = labels.map(l => typeof l === 'object' ? l._id : l);
      
      // Get full assignee objects for optimistic UI — assigneeDetailsById is
      // the authoritative, continuously-merged source (see its declaration);
      // teamMembers is only a fallback for the rare case a very recently
      // picked member hasn't made it into the map yet.
      const assigneeObjects = assignees.map(assigneeId => {
        if (typeof assigneeId === 'object' && assigneeId._id) return assigneeId;
        const member = assigneeDetailsById[assigneeId] || teamMembers.find(m => m._id === assigneeId);
        return member || { _id: assigneeId, name: 'Unknown', email: '' };
      });
      
      /**
       * Helper to prepare time entry for backend
       * CRITICAL: Include _id for existing entries to preserve ownership
       * Exclude _id for new entries so backend assigns current user
       */

      // Create updates for backend (with IDs)
      const backendUpdates = {
        title,
        description,
        assignees: assignees.length > 0 ? assignees : null,
        priority: priority || null,
        status,
        dueDate: dueDate ? new Date(dueDate).toISOString() : null,
        startDate: startDate ? new Date(startDate).toISOString() : null,
        labels: labelIds,
        attachments: attachments.length > 0 ? attachments : [],
        coverImage: coverImage ? (typeof coverImage === 'object' ? coverImage._id : coverImage) : null,
        // Properly prepare time entries with _id preservation for ownership
        // estimationTime, loggedTime, billedTime REMOVED - handled independently
      };
      
      // Include full label objects for optimistic UI update
      backendUpdates._labelsPopulated = labels.filter(l => typeof l === 'object' && l.name);
      // Include full assignee objects for optimistic UI update
      backendUpdates._assigneesPopulated = assigneeObjects;
      // Include full coverImage object for optimistic UI update
      if (coverImage) {
        if (typeof coverImage === 'object' && coverImage.url) {
          // Already a full object with URL
          backendUpdates._coverImagePopulated = coverImage;
        } else {
          // coverImage is an ID string or object without url - try to find the full object
          const coverImageId = typeof coverImage === 'object' ? coverImage._id : coverImage;
          
          // First try from local attachments state
          let coverAttachment = attachments.find(att => 
            (att._id === coverImageId || att.id === coverImageId) && att.url
          );
          
          // If not found in local state, try from attachment store
          if (!coverAttachment) {
            const entityKey = getEntityKey('card', card._id || card.id);
            const storeAttachments = useAttachmentStore.getState().attachments[entityKey] || [];
            coverAttachment = storeAttachments.find(att => 
              (att._id === coverImageId || att.id === coverImageId) && att.url
            );
          }
          
          if (coverAttachment) {
            backendUpdates._coverImagePopulated = coverAttachment;
          }
        }
      }
      
      const updates = backendUpdates;

      // Check if status has changed and move card if needed
      // Note: This part is tricky to do optimistically if it fails, but for UI speed we proceed
      if (status !== card.status) {
        // Move card logic - we trigger this but don't await to block the UI close
         Database.getLists(card.board?._id || card.board || currentProject?._id).then(listsResponse => {
            const targetListObj = listsResponse.data.find(list =>
              list.title.toLowerCase().replace(/\s+/g, '-') === status
            );
            if (targetListObj) {
               onMoveCard(card._id, targetListObj._id, 0).catch(console.error);
            }
         }).catch(console.error);
      }

      // Fire and forget (from UI perspective)
      onUpdate(updates).catch(error => {
         console.error("Background save failed:", error);
         toast.error("Failed to save changes regarding the last update. Please refresh.");
      });
      
      // Immediate feedback
      toast.success("Task updated!");
      onClose();
    } catch (error) {
      console.error("Error preparing save:", error);
      toast.error("Failed to save changes");
    }
  };

  const handleAddComment = async () => {
    // newComment may be HTML; check plain text or HTML content (images, etc.)
    const plain = (newComment || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
    const hasHtmlContent = newComment && /<img|<a|<div/.test(newComment);
    if (!plain && !hasHtmlContent) return;
    const cardId = card.id || card._id;
    if (!cardId) return;

    try {
      // Use optimistic update
      const { promise } = await commentService.addCommentOptimistic({
        type: 'card',
        entityId: cardId,
        htmlContent: newComment,
        user
      });

      // Clear input immediately
      setNewComment("");
      
      // Show success toast immediately
      toast.success("Comment added!");

      // Wait for server save in background
      try {
        await promise;
      } catch (error) {
        toast.error("Failed to save comment to server");
      }
    } catch (error) {
      console.error("Error adding comment:", error);
      toast.error("Failed to add comment");
    }
  };

  const handleDeleteAttachment = (attachmentIdOrIndex) => {
    // Remove attachment by comparing with both _id and index
    const filteredAttachments = attachments.filter((a, idx) => {
      const attachmentId = a._id || a.id;
      // Return true to keep, false to remove
      if (attachmentIdOrIndex === idx) return false; // If passed index
      if (attachmentId === attachmentIdOrIndex) return false; // If passed ID
      return true;
    });
    setAttachments(filteredAttachments);
  };

  // Handle comment edit
  const handleEditComment = async (commentId, newContent) => {
    const cardId = card.id || card._id;
    if (!cardId || !commentId) return;

    try {
      await commentService.updateComment(commentId, newContent, 'card', cardId);
      // State is updated via commentService.onCommentsUpdated subscription
      toast.success("Comment updated!");
    } catch (error) {
      console.error("Error updating comment:", error);
      toast.error("Failed to update comment");
    }
  };

  // Handle comment delete
  const handleDeleteComment = async (commentId) => {
    const cardId = card.id || card._id;
    if (!cardId || !commentId) return;

    try {
      await commentService.deleteComment(commentId, 'card', cardId);
      // State is updated via commentService.onCommentsUpdated subscription
      toast.success("Comment deleted!");
    } catch (error) {
      console.error("Error deleting comment:", error);
      toast.error("Failed to delete comment");
    }
  };

  const fetchSubtasks = async () => {
    if (!card?._id) return;
    setSubtasksLoading(true);
    try {
      const response = await Database.getSubtasks(card._id);
      setSubtasks(response.data || []);
    } catch (error) {
      console.error("Error loading subtasks:", error);
    } finally {
      setSubtasksLoading(false);
    }
  };

  // Recurring Task Functions
  const handleSaveRecurrence = async (recurrenceData) => {
    try {
      if (existingRecurrence) {
        // Update existing recurrence
        await Database.updateRecurrence(existingRecurrence._id, recurrenceData);
        const response = await Database.getRecurrenceByCard(card._id);
        setExistingRecurrence(response.data || null);
      } else {
        // Create new recurrence
        await Database.createRecurrence(recurrenceData);
        const response = await Database.getRecurrenceByCard(card._id);
        setExistingRecurrence(response.data || null);
      }
      // Refresh subtasks to show newly created recurring subtask
      fetchSubtasks();
    } catch (error) {
      console.error("Error saving recurrence:", error);
      throw error;
    }
  };

  const handleDeleteRecurrence = async (recurrenceId) => {
    try {
      await Database.deleteRecurrence(recurrenceId);
      setExistingRecurrence(null);
    } catch (error) {
      console.error("Error deleting recurrence:", error);
      throw error;
    }
  };

  const handleCreateSubtask = async () => {
    const title = newSubtaskTitle.trim(), cardId = card?._id;
    if (!title || !cardId || subtaskCreation.current?.pending) return;
    const previous = subtaskCreation.current;
    const operationId = previous?.cardId === cardId && previous.title === title
      ? previous.operationId
      : Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('');
    subtaskCreation.current = { cardId, title, operationId, pending: true };
    try {
      const { data: created } = await Database.createSubtask(cardId, { title, operationId });
      setSubtasks(current => current.some(item => item._id === created._id) ? current : [...current, created]);
      setNewSubtaskTitle(current => current.trim() === title ? '' : current);
      subtaskCreation.current = null;
    } catch (error) {
      subtaskCreation.current.pending = false;
      toast.error(error.message || 'Failed to create subtask');
    }
  };

  const handleToggleSubtask = useCallback((subtask) => {
    if (!subtask?._id) return;
    
    const newStatus = subtask.status === 'done' || subtask.completed ? 'todo' : 'done';
    
    // 1. Optimistic Update Local State immediately
    setSubtasks(prev => prev.map(s => 
      s._id === subtask._id ? { ...s, status: newStatus, completed: newStatus === 'done', _isModifying: true } : s
    ));

    // 2. Perform API call in background (fire and forget)
    Database.updateSubtask(subtask._id, {
      status: newStatus
    }).then(() => {
      // Clear modifying state on success
      setSubtasks(prev => prev.map(s => 
        s._id === subtask._id ? { ...s, _isModifying: false } : s
      ));
    }).catch(error => {
      console.error("Error updating subtask:", error);
      toast.error("Failed to update subtask");
      
      // 3. Rollback on failure
      setSubtasks(prev => prev.map(s => 
        s._id === subtask._id ? { ...s, status: subtask.status, completed: subtask.completed, _isModifying: false } : s
      ));
    });
  }, []);

  const handleDeleteSubtask = async (subtask) => {
    if (!subtask?._id) return;
    // Open app DeletePopup instead of using browser confirm
    setDeletePopup({ isOpen: true, type: 'subtask', data: subtask });
  };

  const handleConfirmGlobalDelete = async () => {
    const { type, data } = deletePopup;
    if (!type) return;

    try {
      if (type === 'subtask' && data && data._id) {
        setDeleteLoading(true);
        await Database.deleteSubtask(data._id);
        await fetchSubtasks();
        toast.success("Subtask deleted");
      } else if (type === 'task') {
        setDeleteLoading(true);
        await executeDelete();
      }
    } catch (error) {
      console.error('Error deleting item:', error);
      toast.error('Failed to delete item');
    } finally {
      setDeleteLoading(false);
      setDeletePopup(prev => ({ ...prev, isOpen: false }));
    }
  };

  const handleOpenSubtask = (subtask) => {
    if (!subtask?._id) return;
    onOpenChild?.({
      type: 'subtask',
      entityId: subtask._id,
      label: subtask.title,
      initialData: subtask,
      parentId: card._id
    });
  };

  // Memoized utility functions
  const getPriorityColor = useCallback((priority) => {
    const colors = {
      critical: "bg-red-100 text-red-700 border-red-300",
      high: "bg-orange-100 text-orange-700 border-orange-300",
      medium: "bg-yellow-100 text-yellow-700 border-yellow-300",
      low: "bg-green-100 text-green-700 border-green-300",
    };
    return (
      colors[priority?.toLowerCase()] ||
      "bg-gray-100 text-gray-700 border-gray-300"
    );
  }, []);

  const getStatusColor = useCallback((status) => {
    const colors = {
      done: "bg-green-100 text-green-700",
      "in-progress": "bg-blue-100 text-blue-700",
      review: "bg-purple-100 text-purple-700",
      todo: "bg-gray-100 text-gray-700",
    };
    return colors[status?.toLowerCase()] || "bg-gray-100 text-gray-700";
  }, []);

  const modalVariants = {
    hidden: { opacity: 0, scale: 0.95 },
    visible: { opacity: 1, scale: 1 },
    exit: { opacity: 0, scale: 0.95 },
  };

  const overlayClass = themeOverlay[theme] || themeOverlay.blue;

  const resolvedProjectId =
    (typeof card?.board === "object" && card?.board?._id) ||
    (typeof card?.board === "string" && card.board) ||
    currentProject?._id ||
    null;

  const taskId = card?._id || card?.id;

  // Archive handler
  const handleArchiveCard = async () => {
    if (!taskId) return;
    setIsArchiving(true);
    try {
      const response = await Database.archiveCard(taskId);
      if (response.success && response.data) {
        // Update store with the full response data to ensure isArchived is set correctly
        useWorkflowStore.getState().updateCard(taskId, { 
          ...response.data,
          isArchived: true 
        });
        toast.success("Task archived successfully");
        onClose(); // Close modal
      } else {
        throw new Error('Archive failed');
      }
    } catch (error) {
      console.error("Error archiving card:", error);
      toast.error("Failed to archive task");
    } finally {
      setIsArchiving(false);
      setShowArchiveConfirmation(false);
    }
  };

  // Restore handler
  const handleRestoreCard = async () => {
    if (!taskId) return;
    setIsArchiving(true);
    
    // Dispatch event BEFORE API call for optimistic UI update in WorkFlow.jsx
    // This allows WorkFlow to immediately move the card from archived to active view
    window.dispatchEvent(new CustomEvent('card-restored-from-modal', {
      detail: {
        cardId: taskId,
        card: card // Pass full card data for optimistic update
      }
    }));
    
    try {
      const response = await Database.restoreCard(taskId);
      if (response.success && response.data) {
        // Fetch fully populated card and update locally to avoid UI gaps
        const full = await Database.getCard(taskId);
        const hydrated = full.data || full;
        useWorkflowStore.getState().updateCardLocal(taskId, {
          isArchived: false,
          archivedAt: null,
          autoDeleteAt: null,
          title: hydrated.title,
          description: hydrated.description,
          status: hydrated.status,
          priority: hydrated.priority,
          dueDate: hydrated.dueDate,
          position: hydrated.position,
          assignees: Array.isArray(hydrated.assignees) ? hydrated.assignees : undefined,
          members: Array.isArray(hydrated.members) ? hydrated.members : undefined,
          labels: Array.isArray(hydrated.labels) ? hydrated.labels : undefined,
          coverImage: hydrated.coverImage !== undefined ? hydrated.coverImage : undefined,
          hasRecurrence: hydrated.hasRecurrence,
        });
        toast.success("Task restored successfully");
        onClose(); // Close modal
      } else {
        // Rollback: dispatch event to revert the optimistic update
        window.dispatchEvent(new CustomEvent('card-restore-failed', {
          detail: { cardId: taskId, card }
        }));
        throw new Error('Restore failed');
      }
    } catch (error) {
      console.error("Error restoring card:", error);
      // Rollback: dispatch event to revert the optimistic update
      window.dispatchEvent(new CustomEvent('card-restore-failed', {
        detail: { cardId: taskId, card }
      }));
      toast.error("Failed to restore task");
    } finally {
      setIsArchiving(false);
      setShowRestoreConfirmation(false);
    }
  };

  const executeDelete = async () => {
    if (!taskId || !onDelete) return;
    setDeleteLoading(true);
    try {
      await onDelete(taskId, { skipConfirm: true, showToast: false, closeModals: true });
      toast.success("Deleted successfully");
    } catch (error) {
      console.error("Error deleting task:", error);
      toast.error("Failed to delete task");
    } finally {
      setDeleteLoading(false);
    }
  };

  const handleSidebarDelete = async () => {
    if (!taskId) return;
    // Use DeletePopup instead of window.confirm for consistent UX
    setDeletePopup({ isOpen: true, type: 'task', data: { _id: taskId, title: card?.title } });
  };

  return (
    <>
    <AnimatePresence>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        className={`fixed inset-0 flex items-center justify-center p-4 overflow-hidden overscroll-contain backdrop-blur-sm ${overlayClass}`}
        style={{ zIndex: 60 + depth }}
        onClick={(e) => e.target === e.currentTarget && handleRequestClose()}
      >
        <motion.div
          ref={modalContentRef}
          variants={modalVariants}
          initial="hidden"
          animate="visible"
          exit="exit"
          transition={{ duration: 0.2 }}
          className="bg-white rounded-xl w-full max-w-7xl shadow-2xl max-h-[min(95vh,calc(100vh-2rem))] overflow-y-auto overscroll-contain relative"
        >
          {cardDataLoading ? (
            <div className="p-6 lg:p-8 animate-pulse">
              {/* Loading Skeleton */}
              <div className="flex items-start justify-between mb-6 border-b border-gray-200 pb-4">
                <div className="flex-1">
                  <div className="h-4 bg-gray-200 rounded w-1/3 mb-4"></div>
                  <div className="h-8 bg-gray-200 rounded w-2/3"></div>
                </div>
                <div className="flex items-center gap-2 ml-4">
                  <div className="h-10 w-32 bg-gray-200 rounded"></div>
                  <div className="h-10 w-10 bg-gray-200 rounded"></div>
                </div>
              </div>
              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <div className="lg:col-span-2 space-y-6">
                  <div className="h-32 bg-gray-200 rounded"></div>
                  <div className="h-48 bg-gray-200 rounded"></div>
                  <div className="h-64 bg-gray-200 rounded"></div>
                </div>
                <div className="space-y-4">
                  <div className="h-24 bg-gray-200 rounded"></div>
                  <div className="h-24 bg-gray-200 rounded"></div>
                  <div className="h-24 bg-gray-200 rounded"></div>
                </div>
              </div>
              <div className="flex items-center justify-center mt-8">
                <RefreshCw className="w-6 h-6 text-blue-500 animate-spin" />
                <span className="ml-2 text-gray-600">Loading card details...</span>
              </div>
            </div>
          ) : (
          <div className="p-6 lg:p-8">
            {/* Header */}
            <div className="flex items-start justify-between mb-6 border-b border-gray-200 pb-4">
              <div className="flex-1">
                <div className="mb-3">
                  <BreadcrumbNavigation />
                </div>
                <div className="flex items-start gap-3">
                  <AlignLeft
                    size={24}
                    className="text-gray-600 mt-1 flex-shrink-0"
                  />
                  <div className="flex-1">
                    <input
                      type="text"
                      value={title}
                      onChange={(e) => setTitle(e.target.value)}
                      className="text-2xl font-bold w-full border-none outline-none focus:bg-gray-50 rounded px-2 py-1 -ml-2 text-gray-900 transition-colors"
                      placeholder="Task title"
                    />
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 ml-4">
                {/* Set Recurring Button - Only shown on main task modal */}
                <motion.button
                  whileHover={{ scale: 1.05, y: -1 }}
                  whileTap={{ scale: 0.95 }}
                  onClick={() => setShowRecurringModal(true)}
                  className={`flex items-center gap-2 px-4 py-2.5 rounded-lg text-sm font-medium transition-all duration-200 shadow-sm ${
                    existingRecurrence
                      ? `bg-gradient-to-r from-${theme}-50 to-${theme}-100 text-${theme}-700 border border-${theme}-200 hover:from-${theme}-100 hover:to-${theme}-150 hover:shadow-md`
                      : `bg-gradient-to-r from-${theme}-500 to-${theme}-600 text-white hover:from-${theme}-600 hover:to-${theme}-700 hover:shadow-lg`
                  }`}
                  title={existingRecurrence ? 'Edit Recurring Settings' : 'Set Recurring'}
                >
                  <RefreshCw size={16} className={`${existingRecurrence ? 'animate-spin-slow text-${theme}-600' : 'text-white'} transition-colors`} />
                  {existingRecurrence ? 'Recurring' : 'Set Recurring'}
                </motion.button>
                <CardActionMenu
                  entityType="task"
                  ids={{
                    projectId: resolvedProjectId,
                    taskId,
                    departmentId: (() => {
                      const dept = card?.board?.department || currentProject?.department || departments.find(d => d._id === card?.department);
                      return typeof dept === 'object' ? dept?._id : dept;
                    })()
                  }}
                  onDelete={executeDelete}
                  onArchive={() => setShowArchiveConfirmation(true)}
                  onUnarchive={() => setShowRestoreConfirmation(true)}
                  isArchived={card?.isArchived || false}
                  isDeleting={deleteLoading}
                  isArchiving={isArchiving}
                  disabled={!taskId}
                  entityData={card}
                  currentDepartmentId={(() => {
                    const dept = card?.board?.department || currentProject?.department || departments.find(d => d._id === card?.department);
                    return typeof dept === 'object' ? dept?._id : dept;
                  })()}
                  currentProjectId={resolvedProjectId}
                  currentListId={typeof card?.list === 'object' ? card?.list?._id : card?.list}
                />
                <motion.button
                  whileHover={{ scale: 1.1 }}
                  whileTap={{ scale: 0.9 }}
                  onClick={handleRequestClose}
                  className="text-gray-400 hover:text-gray-600 hover:bg-gray-100 p-2 rounded-lg transition-colors"
                  aria-label="Close"
                >
                  <X size={24} />
                </motion.button>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 lg:gap-8">
              {/* Main Content - 2 columns */}
              <div className="lg:col-span-2 space-y-6 lg:space-y-8">
                {/* Status & Priority Badges */}
                <div className="flex flex-wrap gap-2">
                  {status && (
                    <span
                      className={`px-3 py-1.5 rounded-lg text-sm font-medium ${getStatusColor(
                        status
                      )}`}
                    >
                      {status}
                    </span>
                  )}
                  {priority && (
                    <span
                      className={`px-3 py-1.5 rounded-lg text-sm font-medium border ${getPriorityColor(
                        priority
                      )}`}
                    >
                      <AlertCircle size={14} className="inline mr-1" />
                      {priority}
                    </span>
                  )}
                </div>

                {/* Labels */}
                {labels.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {labels.map((label, index) => {
                      // Handle both object labels (new) and string labels (legacy)
                      const isObject = typeof label === 'object' && label !== null;
                      const labelName = isObject ? label.name : String(label || '').trim();
                      const labelColor = isObject && label.color ? label.color : '#3B82F6';
                      const labelId = isObject ? label._id : `label-${index}`;
                      
                      if (!labelName) return null;
                      
                      // Calculate contrasting text color
                      const hex = labelColor.replace('#', '');
                      const r = parseInt(hex.substr(0, 2), 16);
                      const g = parseInt(hex.substr(2, 2), 16);
                      const b = parseInt(hex.substr(4, 2), 16);
                      const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
                      const textColor = luminance > 0.5 ? '#1F2937' : '#FFFFFF';
                      
                      return (
                        <motion.span
                          key={labelId}
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          className="px-3 py-1.5 rounded-lg text-sm font-medium flex items-center gap-2 shadow-sm"
                          style={{
                            backgroundColor: labelColor,
                            color: textColor
                          }}
                        >
                          <Tag size={14} />
                          {labelName}
                        </motion.span>
                      );
                    })}
                  </div>
                )}

                {/* Dates */}
                {(startDate || dueDate) && (
                  <div className="flex gap-4 p-4 bg-gray-50 rounded-lg border border-gray-200">
                    {startDate && (
                      <div className="flex items-center gap-2 text-sm">
                        <AlertCircle size={16} className="text-gray-500" style={{ transform: 'rotate(180deg)' }} />
                        <span className="text-gray-600">Start:</span>
                        <span className="font-medium text-gray-900">
                          {new Date(startDate).toLocaleDateString()}
                        </span>
                      </div>
                    )}
                    {dueDate && (
                      <div className="flex items-center gap-2 text-sm">
                        <AlertCircle size={16} className="text-gray-500" style={{ transform: 'rotate(180deg)' }} />
                        <span className="text-gray-600">Due:</span>
                        <span className="font-medium text-gray-900">
                          {new Date(dueDate).toLocaleDateString()}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {/* Card Description Component */}
                <CardDescription
                  description={description}
                  teamMembers={teamMembers}
                  onChange={setDescription}
                  onImageUpload={uploadImageForDescription}
                  modalContainerRef={modalContentRef}
                  cardId={card._id || card.id}
                  onVersionRollback={setDescription}
                />

                {/* Time Tracking Component */}
                <TaskLiveTimeSummary taskId={card._id} />
                <TimeTrackingSection
                  estimationEntries={estimationEntries}
                  loggedTime={loggedTime}
                  manualInterval={manualInterval}
                  onManualIntervalChange={patch => setManualInterval(value => ({ ...value, ...patch }))}
                  savingManualLog={savingManualLog}
                  billedTime={billedTime}
                  newEstimationHours={newEstimationHours}
                  newEstimationMinutes={newEstimationMinutes}
                  newEstimationReason={newEstimationReason}
                  newEstimationDate={newEstimationDate}
                  newLoggedHours={newLoggedHours}
                  newLoggedMinutes={newLoggedMinutes}
                  newLoggedDescription={newLoggedDescription}
                  newLoggedDate={newLoggedDate}
                  newBilledHours={newBilledHours}
                  newBilledMinutes={newBilledMinutes}
                  newBilledDescription={newBilledDescription}
                  newBilledDate={newBilledDate}
                  editingEstimation={editingEstimation}
                  editingLogged={editingLogged}
                  editingBilled={editingBilled}
                  editEstimationHours={editEstimationHours}
                  editEstimationMinutes={editEstimationMinutes}
                  editEstimationReason={editEstimationReason}
                  editEstimationDate={editEstimationDate}
                  editLoggedHours={editLoggedHours}
                  editLoggedMinutes={editLoggedMinutes}
                  editLoggedDescription={editLoggedDescription}
                  editLoggedDate={editLoggedDate}
                  editBilledHours={editBilledHours}
                  editBilledMinutes={editBilledMinutes}
                  editBilledDescription={editBilledDescription}
                  editBilledDate={editBilledDate}
                  onEstimationHoursChange={setNewEstimationHours}
                  onEstimationMinutesChange={setNewEstimationMinutes}
                  onEstimationReasonChange={setNewEstimationReason}
                  onEstimationDateChange={setNewEstimationDate}
                  onLoggedHoursChange={setNewLoggedHours}
                  onLoggedMinutesChange={setNewLoggedMinutes}
                  onLoggedDescriptionChange={setNewLoggedDescription}
                  onLoggedDateChange={setNewLoggedDate}
                  onBilledHoursChange={setNewBilledHours}
                  onBilledMinutesChange={setNewBilledMinutes}
                  onBilledDescriptionChange={setNewBilledDescription}
                  onBilledDateChange={setNewBilledDate}
                  onEditEstimationHoursChange={setEditEstimationHours}
                  onEditEstimationMinutesChange={setEditEstimationMinutes}
                  onEditEstimationReasonChange={setEditEstimationReason}
                  onEditEstimationDateChange={setEditEstimationDate}
                  onEditLoggedHoursChange={setEditLoggedHours}
                  onEditLoggedMinutesChange={setEditLoggedMinutes}
                  onEditLoggedDescriptionChange={setEditLoggedDescription}
                  onEditLoggedDateChange={setEditLoggedDate}
                  onEditBilledHoursChange={setEditBilledHours}
                  onEditBilledMinutesChange={setEditBilledMinutes}
                  onEditBilledDescriptionChange={setEditBilledDescription}
                  onEditBilledDateChange={setEditBilledDate}
                  onAddEstimation={handleAddEstimation}
                  onAddLoggedTime={handleAddLoggedTime}
                  onAddBilledTime={handleAddBilledTime}
                  onStartEditingEstimation={startEditingEstimation}
                  onStartEditingLogged={startEditingLogged}
                  onStartEditingBilled={startEditingBilled}
                  onSaveEstimationEdit={saveEstimationEdit}
                  onSaveLoggedEdit={saveLoggedEdit}
                  onSaveBilledEdit={saveBilledEdit}
                  onCancelEstimationEdit={cancelEstimationEdit}
                  onCancelLoggedEdit={cancelLoggedEdit}
                  onCancelBilledEdit={cancelBilledEdit}
                  onConfirmDeleteEstimation={confirmDeleteEstimation}
                  onConfirmDeleteLoggedTime={confirmDeleteLoggedTime}
                  onConfirmDeleteBilledTime={confirmDeleteBilledTime}
                  card={card}
                  estimationValidationError={estimationValidationError}
                  loggedValidationError={loggedValidationError}
                  billedValidationError={billedValidationError}
                  canAccessBilledTime={canAccessBilledTime}
                  billedTimeLoading={billedTimeLoading}
                  billedTimeError={billedTimeError}
                  onRetryBilledTime={retryBilling}
                  billedTimeHiddenReason={billedTimeHiddenReason}
                  project={billingProject}
                  billingSource={{ sourceType: 'task', sourceId: card._id || card.id }}
                />

                {/* Subtasks Component */}
                <SubtasksSection
                  items={subtasks}
                  loading={subtasksLoading}
                  newItemTitle={newSubtaskTitle}
                  onNewItemTitleChange={setNewSubtaskTitle}
                  onCreateItem={handleCreateSubtask}
                  onToggleComplete={handleToggleSubtask}
                  onDeleteItem={handleDeleteSubtask}
                  onOpenItem={handleOpenSubtask}
                  theme={theme}
                />

                {/* Attachments Component */}
                <AttachmentsSection 
                  entityType="card"
                  entityId={card._id || card.id}
                  boardId={card?.board?._id || card?.board}
                  onDeleteAttachment={handleDeleteAttachment}
                  onAttachmentAdded={(newAttachments) => {
                    setAttachments(prev => [...prev, ...newAttachments]);
                  }}
                  currentCoverImageId={coverImage?._id || coverImage}
                  onCoverChange={async (coverData) => {
                    // Optimistic UI update: Update local state immediately
                    if (coverData && coverData._id) {
                      setCoverImage(coverData);
                      setCoverImageOptimistic(coverData);
                      
                      // Update the workflow store so the card on the board shows the cover immediately
                      try {
                        await onUpdate({ 
                          coverImage: coverData,
                          _coverImagePopulated: coverData // Include full object for optimistic UI
                        });
                      } catch (error) {
                        console.error('Error updating cover in workflow store:', error);
                      }
                      
                      toast.success('Cover image updated!');
                    }
                  }}
                />

                {/* Comments & Activity Section with Tabs */}
                <div className="mt-8">
                  <TabsContainer 
                    activeTab={activeTab}
                    onTabChange={setActiveTab}
                    tabs={[
                      { 
                        id: "comments", 
                        label: "Comments", 
                        icon: MessageSquare,
                        badge: comments.length
                      },
                      { 
                        id: "activity", 
                        label: "Activity", 
                        icon: Activity,
                        badge: activities.length
                      }
                    ]}
                  />
                  
                  <motion.div
                    key={activeTab}
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -10 }}
                    transition={{ duration: 0.2 }}
                  >
                    {activeTab === "comments" ? (
                      <CommentsSection
                        comments={comments}
                        newComment={newComment}
                        teamMembers={teamMembers}
                        onCommentChange={setNewComment}
                        onAddComment={handleAddComment}
                        onImageUpload={uploadImageForComment}
                        modalContainerRef={modalContentRef}
                        onEditComment={handleEditComment}
                        onDeleteComment={handleDeleteComment}
                        cardId={card._id || card.id}
                        enableCloudinaryAttachments={true}
                      />
                    ) : (
                      <ActivitySection
                        activities={activities}
                        loading={activitiesLoading}
                        teamMembers={teamMembers}
                        assigneeDetailsById={assigneeDetailsById}
                        type="task"
                      />
                    )}
                  </motion.div>
                </div>
              </div>

              {/* Sidebar Component */}
              <CardSidebar
                saving={saving}
                onSave={handleSave}
                assignees={assignees}
                teamMembers={teamMembers}
                assigneeDetailsById={assigneeDetailsById}
                departments={departments}
                priority={priority}
                status={status}
                dueDate={dueDate}
                startDate={startDate}
                labels={labels}
                availableStatuses={availableStatuses}
                searchQuery={searchQuery}
                isDropdownOpen={isDropdownOpen}
                groupedFilteredMembers={groupedFilteredMembers}
                expandedDepartments={expandedDepartments}
                onPriorityChange={setPriority}
                onStatusChange={setStatus}
                onDueDateChange={setDueDate}
                onStartDateChange={setStartDate}
                onLabelsChange={setLabels}
                onSelectMember={handleSelectMember}
                onRemoveAssignee={handleRemoveAssignee}
                onToggleDepartment={toggleDepartment}
                onSearchQueryChange={setSearchQuery}
                onIsDropdownOpenChange={setIsDropdownOpen}
                onDeleteCard={handleSidebarDelete}
                card={card}
                boardId={card?.board?._id || card?.board}
                entityType="card"
              />
            </div>
          </div>
          )}
        </motion.div>
      </motion.div>
    </AnimatePresence>
    {/* Delete confirmation popup for subtasks */}
    <DeletePopup
      isOpen={deletePopup.isOpen}
      onCancel={() => setDeletePopup(prev => ({ ...prev, isOpen: false }))}
      onConfirm={handleConfirmGlobalDelete}
      itemType={deletePopup.type || 'subtask'}
      isLoading={deleteLoading}
    />

    {/* Recurring Settings Modal - Only for main task (outside AnimatePresence to avoid key conflicts) */}
    <RecurringSettingsModal
      isOpen={showRecurringModal}
      onClose={() => setShowRecurringModal(false)}
      card={card}
      existingRecurrence={existingRecurrence}
      onSave={handleSaveRecurrence}
      onDelete={handleDeleteRecurrence}
    />

    {/* Archive Confirmation Modal */}
    <ArchiveConfirmationModal
      isOpen={showArchiveConfirmation}
      taskName={card?.title || 'Task'}
      onConfirm={handleArchiveCard}
      onCancel={() => setShowArchiveConfirmation(false)}
      isLoading={isArchiving}
    />

    {/* Restore Confirmation Modal */}
    <RestoreConfirmationModal
      isOpen={showRestoreConfirmation}
      taskName={card?.title || 'Task'}
      onConfirm={handleRestoreCard}
      onCancel={() => setShowRestoreConfirmation(false)}
      isLoading={isArchiving}
    />

    {/* Unsaved Changes Protection Modal */}
    <UnsavedChangesModal
      isOpen={showUnsavedModal}
      entityName={title || card?.title || 'Task'}
      dirtyFields={dirtyFields}
      saving={saving}
      onSave={async () => {
        setShowUnsavedModal(false);
        await handleSave();
      }}
      onDiscard={() => {
        setShowUnsavedModal(false);
        onClose();
      }}
      onContinueEditing={() => setShowUnsavedModal(false)}
    />
  </>
  );
});

export default CardDetailModal;
