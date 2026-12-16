import { supabase } from './supabaseClient';
import {
  RideListing,
  RideRequest,
  UserProfile,
  UnlockedContact,
  NewRideInput,
} from '../types';

/**
 * Map the get_my_convoy_identity() RPC payload (profiles ∪ convoy_contacts) to UserProfile.
 */
function mapIdentity(row: any): UserProfile {
  return {
    id: row.id,
    user_net_id: row.user_net_id || '',
    full_name: row.full_name || '',
    phone_number: row.phone_number || undefined,
    whatsapp_number: row.whatsapp_number || undefined,
    gender: (row.gender as UserProfile['gender']) ?? null,
    gender_verified: Boolean(row.gender_verified),
    department: row.department || undefined,
    year_of_study: row.year_of_study ?? undefined,
    batch_year: row.batch_year ?? undefined,
    has_contact: Boolean(row.has_contact),
    is_verified: Boolean(row.gender_verified),
  };
}

/**
 * Fetch all active rides from the sanitized public view.
 * Zero PII is exposed.
 */
export async function fetchLiveRides(): Promise<{ data: RideListing[]; error: string | null }> {
  try {
    const { data, error } = await supabase
      .from('commute_public_rides')
      .select('*')
      .order('departure_date', { ascending: true })
      .order('departure_time', { ascending: true });

    if (error) {
      console.error('Error fetching live rides:', error.message);
      return { data: [], error: error.message };
    }

    return { data: (data as RideListing[]) || [], error: null };
  } catch (err: any) {
    return { data: [], error: err.message || 'Network error fetching rides' };
  }
}

/**
 * Fetch the signed-in student's merged identity (verified profiles ∪ Convoy contact).
 * Gender here is VERIFIED-only (from the shared profiles table) and may be null.
 * The `userId` argument is accepted for call-site compatibility; the RPC uses auth.uid().
 */
export async function fetchUserProfile(_userId?: string): Promise<UserProfile | null> {
  try {
    const { data, error } = await supabase.rpc('get_my_convoy_identity');
    if (error) {
      console.error('Error fetching identity:', error.message);
      return null;
    }
    if (!data) return null;
    return mapIdentity(data);
  } catch {
    return null;
  }
}

/**
 * Save the student's Convoy CONTACT data (phone / WhatsApp + display fallbacks) into
 * convoy_contacts. Gender is never written here — it is verified from the shared
 * profiles table (SRM Student Portal). Returns the freshly merged identity.
 */
export async function saveUserProfile(
  profile: UserProfile
): Promise<{ success: boolean; profile?: UserProfile | null; error: string | null }> {
  try {
    const { error } = await supabase
      .from('convoy_contacts')
      .upsert(
        {
          id: profile.id,
          full_name: profile.full_name,
          phone_number: profile.phone_number || '',
          whatsapp_number: profile.whatsapp_number || profile.phone_number || null,
          department: profile.department || null,
          year_of_study: profile.year_of_study ?? null,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      );

    if (error) return { success: false, error: error.message };

    // Re-read the merged identity so callers get verified gender alongside the contact.
    const merged = await fetchUserProfile(profile.id);
    return { success: true, profile: merged, error: null };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Insert a new ride into commute_rides and commute_exam_details.
 */
export async function createLiveRide(
  ride: NewRideInput
): Promise<{ success: boolean; rideId?: string; error: string | null }> {
  try {
    const { data: rideData, error: rideError } = await supabase
      .from('commute_rides')
      .insert({
        host_id: ride.host_id,
        ride_category: ride.ride_category,
        origin: ride.origin,
        destination: ride.destination,
        departure_date: ride.departure_date,
        departure_time: ride.departure_time,
        transport_mode: ride.transport_mode,
        vehicle_type: ride.vehicle_type || null,
        total_seats: ride.total_seats,
        available_seats: ride.available_seats,
        fare_type: ride.fare_type,
        estimated_cost_inr: ride.estimated_cost_inr || null,
        gender_preference: ride.gender_preference,
        notes: ride.notes || null,
        status: 'active',
      })
      .select('id')
      .single();

    if (rideError) return { success: false, error: rideError.message };

    const newRideId = rideData.id;

    // If it is an exam ride, insert exam details
    if (ride.ride_category === 'exam' && ride.exam_session && ride.exam_venue) {
      const { error: examError } = await supabase
        .from('commute_exam_details')
        .insert({
          ride_id: newRideId,
          session: ride.exam_session,
          venue: ride.exam_venue,
          course_code: ride.exam_course_code || null,
        });

      if (examError) console.error('Error inserting exam details:', examError.message);
    }

    return { success: true, rideId: newRideId, error: null };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Update an existing ride in commute_rides and commute_exam_details.
 */
export async function updateLiveRide(
  rideId: string,
  ride: Partial<NewRideInput>
): Promise<{ success: boolean; error: string | null }> {
  try {
    const updatePayload: Record<string, any> = {
      updated_at: new Date().toISOString(),
    };

    if (ride.origin !== undefined) updatePayload.origin = ride.origin;
    if (ride.destination !== undefined) updatePayload.destination = ride.destination;
    if (ride.departure_date !== undefined) updatePayload.departure_date = ride.departure_date;
    if (ride.departure_time !== undefined) updatePayload.departure_time = ride.departure_time;
    if (ride.transport_mode !== undefined) updatePayload.transport_mode = ride.transport_mode;
    if (ride.vehicle_type !== undefined) updatePayload.vehicle_type = ride.vehicle_type;
    if (ride.total_seats !== undefined) updatePayload.total_seats = ride.total_seats;
    if (ride.available_seats !== undefined) updatePayload.available_seats = ride.available_seats;
    if (ride.fare_type !== undefined) updatePayload.fare_type = ride.fare_type;
    if (ride.estimated_cost_inr !== undefined) updatePayload.estimated_cost_inr = ride.estimated_cost_inr;
    if (ride.gender_preference !== undefined) updatePayload.gender_preference = ride.gender_preference;
    if (ride.notes !== undefined) updatePayload.notes = ride.notes;

    const { error: rideError } = await supabase
      .from('commute_rides')
      .update(updatePayload)
      .eq('id', rideId);

    if (rideError) return { success: false, error: rideError.message };

    // If it is an exam ride, update exam details
    if (ride.exam_session && ride.exam_venue) {
      const { error: examError } = await supabase
        .from('commute_exam_details')
        .upsert(
          {
            ride_id: rideId,
            session: ride.exam_session,
            venue: ride.exam_venue,
            course_code: ride.exam_course_code || null,
          },
          { onConflict: 'ride_id' }
        );

      if (examError) console.error('Error updating exam details:', examError.message);
    }

    return { success: true, error: null };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Submit join request to commute_requests.
 */
export async function submitLiveRequest(input: {
  rideId: string;
  passengerId: string;
  seats: number;
  landmark: string;
  message: string;
}): Promise<{ success: boolean; error: string | null; needsVerification?: boolean }> {
  try {
    // Server-authoritative join: enforces gender preference + seat availability in the DB.
    const { data, error } = await supabase.rpc('convoy_request_to_join', {
      p_ride_id: input.rideId,
      p_seats: input.seats,
      p_landmark: input.landmark || null,
      p_message: input.message || null,
    });

    if (error) return { success: false, error: error.message };

    if (!data?.success) {
      if (data?.error === 'VERIFY_GENDER') {
        return {
          success: false,
          needsVerification: true,
          error: data?.message || 'Verify your gender to join this ride.',
        };
      }
      return { success: false, error: data?.error || 'Failed to send request' };
    }

    // Fire-and-forget host email notification
    fetch('/api/notify-host', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }).catch((err) => console.warn('Host email notification trigger error:', err));

    return { success: true, error: null };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Fetch incoming requests for rides hosted by hostId.
 */
export async function fetchIncomingRequests(hostId: string): Promise<RideRequest[]> {
  try {
    // 1. Get host ride IDs
    const { data: hostRides, error: ridesErr } = await supabase
      .from('commute_rides')
      .select('id, origin, destination, departure_time, departure_date')
      .eq('host_id', hostId);

    if (ridesErr || !hostRides || hostRides.length === 0) return [];

    const rideIds = hostRides.map((r) => r.id);
    const rideMap = new Map(hostRides.map((r) => [r.id, r]));

    // 2. Fetch requests for these rides
    const { data: reqs, error: reqsErr } = await supabase
      .from('commute_requests')
      .select('*')
      .in('ride_id', rideIds)
      .order('created_at', { ascending: false });

    if (reqsErr || !reqs) return [];

    // 3. Fetch VERIFIED identity of passengers (safe columns only; phone stays gated
    //    behind get_ride_contacts and is intentionally not surfaced in the list).
    const passengerIds = Array.from(new Set(reqs.map((r) => r.passenger_id)));
    const { data: profiles } = await supabase
      .from('convoy_student_identity')
      .select('id, user_net_id, full_name, gender, department')
      .in('id', passengerIds);

    const profileMap = new Map(profiles?.map((p) => [p.id, p]) || []);

    return reqs.map((r) => {
      const p = profileMap.get(r.passenger_id);
      const ride = rideMap.get(r.ride_id);
      return {
        id: r.id,
        ride_id: r.ride_id,
        passenger_id: r.passenger_id,
        passenger_net_id: p?.user_net_id || 'student',
        passenger_name: p?.full_name || 'SRM Student',
        passenger_gender: (p?.gender as RideRequest['passenger_gender']) || 'other',
        passenger_department: p?.department || 'SRMIST',
        seats_requested: r.seats_requested,
        pickup_landmark: r.pickup_landmark,
        message: r.message,
        status: r.status,
        created_at: r.created_at,
        ride_origin: ride?.origin,
        ride_destination: ride?.destination,
        ride_departure_time: ride?.departure_time,
        ride_departure_date: ride?.departure_date,
      };
    });
  } catch {
    return [];
  }
}

/**
 * Fetch outgoing requests sent by passengerId.
 */
export async function fetchOutgoingRequests(passengerId: string): Promise<RideRequest[]> {
  try {
    const { data: reqs, error } = await supabase
      .from('commute_requests')
      .select('*')
      .eq('passenger_id', passengerId)
      .order('created_at', { ascending: false });

    if (error || !reqs) return [];

    const rideIds = Array.from(new Set(reqs.map((r) => r.ride_id)));
    const { data: rides } = await supabase
      .from('commute_rides')
      .select('id, origin, destination, departure_time, departure_date')
      .in('id', rideIds);

    const rideMap = new Map(rides?.map((r) => [r.id, r]) || []);

    return reqs.map((r) => {
      const ride = rideMap.get(r.ride_id);
      return {
        id: r.id,
        ride_id: r.ride_id,
        passenger_id: r.passenger_id,
        passenger_name: 'You',
        passenger_gender: 'other',
        seats_requested: r.seats_requested,
        pickup_landmark: r.pickup_landmark,
        message: r.message,
        status: r.status,
        created_at: r.created_at,
        ride_origin: ride?.origin,
        ride_destination: ride?.destination,
        ride_departure_time: ride?.departure_time,
        ride_departure_date: ride?.departure_date,
      };
    });
  } catch {
    return [];
  }
}

/**
 * Update request status (Accept / Reject) and decrement seats on accept.
 * Tries the atomic RPC accept_ride_request / reject_ride_request first.
 * Falls back to client-side updates with strict error checking.
 */
export async function updateRequestStatus(
  requestId: string,
  rideId: string,
  status: 'accepted' | 'rejected',
  seatsRequested?: number
): Promise<{ success: boolean; available_seats?: number; error: string | null }> {
  try {
    // 1. Attempt atomic RPC if available
    const rpcName = status === 'accepted' ? 'accept_ride_request' : 'reject_ride_request';
    const { data: rpcData, error: rpcError } = await supabase.rpc(rpcName, {
      p_request_id: requestId,
    });

    if (!rpcError && rpcData) {
      if (rpcData.success) {
        return {
          success: true,
          available_seats: rpcData.available_seats,
          error: null,
        };
      } else {
        return { success: false, error: rpcData.error || 'Failed to update request' };
      }
    }

    // 2. Client-side fallback if RPC is not installed or errors
    const { error: reqError } = await supabase
      .from('commute_requests')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', requestId);

    if (reqError) return { success: false, error: reqError.message };

    const seatsToDeduct = Math.max(1, Number(seatsRequested) || 1);

    if (status === 'accepted') {
      // Decrement available seats
      const { data: ride, error: rideFetchErr } = await supabase
        .from('commute_rides')
        .select('available_seats')
        .eq('id', rideId)
        .single();

      if (rideFetchErr) {
        console.warn('Could not fetch ride for seat update:', rideFetchErr.message);
      } else if (ride) {
        const currentSeats = typeof ride.available_seats === 'number' ? ride.available_seats : 0;
        const newSeats = Math.max(0, currentSeats - seatsToDeduct);

        const { error: rideUpdateErr } = await supabase
          .from('commute_rides')
          .update({
            available_seats: newSeats,
            status: newSeats === 0 ? 'full' : 'active',
            updated_at: new Date().toISOString(),
          })
          .eq('id', rideId);

        if (rideUpdateErr) {
          console.error('Failed to decrement available seats:', rideUpdateErr.message);
          return { success: false, error: rideUpdateErr.message };
        }

        return { success: true, available_seats: newSeats, error: null };
      }
    } else if (status === 'rejected') {
      // If declining an accepted request, restore seats
      const { data: ride } = await supabase
        .from('commute_rides')
        .select('available_seats, total_seats')
        .eq('id', rideId)
        .single();

      if (ride) {
        const restoredSeats = Math.min(
          ride.total_seats || 4,
          (ride.available_seats ?? 0) + seatsToDeduct
        );
        await supabase
          .from('commute_rides')
          .update({
            available_seats: restoredSeats,
            status: 'active',
            updated_at: new Date().toISOString(),
          })
          .eq('id', rideId);
      }
    }

    return { success: true, error: null };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

/**
 * Unlocks contacts bilaterally via Supabase RPC.
 */
export async function fetchRideContacts(rideId: string): Promise<UnlockedContact[]> {
  try {
    const { data, error } = await supabase.rpc('get_ride_contacts', {
      target_ride_id: rideId,
    });

    if (error || !data) return [];
    return data as UnlockedContact[];
  } catch {
    return [];
  }
}
