import { createSlice, createAsyncThunk } from '@reduxjs/toolkit';
import api from '../../api/axiosInstance';
import { postPunchIn, postPunchOut } from './attendanceSlice';

interface DashboardState {
  data: any | null;
  loading: boolean;
  error: string | null;
}

const initialState: DashboardState = {
  data: null,
  loading: false,
  error: null,
};

export const fetchDashboardSummary = createAsyncThunk(
  'dashboard/fetchSummary',
  async (_, { rejectWithValue }) => {
    try {
      const response = await api.get('/dashboard/summary');
      if (response.data?.status === false) {
        return rejectWithValue(response.data?.message || 'Failed to fetch dashboard summary');
      }
      return response.data;
    } catch (error: any) {
      console.log('Dashboard Error:', error?.response?.data || error.message);
      return rejectWithValue(error.response?.data?.message || 'Failed to fetch dashboard summary');
    }
  }
);

const dashboardSlice = createSlice({
  name: 'dashboard',
  initialState,
  reducers: {
    clearDashboardData: (state) => {
      state.data = null;
      state.error = null;
    },
  },
  extraReducers: (builder) => {
    builder
      .addCase(fetchDashboardSummary.pending, (state) => {
        state.loading = true;
        state.error = null;
      })
      .addCase(fetchDashboardSummary.fulfilled, (state, action) => {
        state.loading = false;
        // Depending on response structure, store it in data
        state.data = action.payload?.data || action.payload;
      })
      .addCase(fetchDashboardSummary.rejected, (state, action) => {
        state.loading = false;
        state.error = action.payload as string;
      })
      .addCase(postPunchIn.fulfilled, (state) => {
        if (state.data) {
          state.data.attendance_state = 'checked_in';
          state.data.can_punch_in = false;
          state.data.can_punch_out = true;
        }
      })
      .addCase(postPunchOut.fulfilled, (state) => {
        if (state.data) {
          state.data.attendance_state = 'checked_out';
          state.data.can_punch_in = true;
          state.data.can_punch_out = false;
        }
      });
  },
});

export const { clearDashboardData } = dashboardSlice.actions;
export default dashboardSlice.reducer;
