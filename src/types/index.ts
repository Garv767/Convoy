export type TransportMode = 'bus' | 'train' | 'cab' | 'private_vehicle';
export type GenderPreference = 'any' | 'female_only' | 'male_only';
export type UserGender = 'female' | 'male' | 'other';
export type FareType = 'split' | 'fixed' | 'free';
export type ExamSession = 'FN' | 'AN';
export type RequestStatus = 'pending' | 'accepted' | 'rejected' | 'cancelled';

export interface UserProfile {
  id: string;
  user_net_id: string;
  full_name: string;
  // Contact data — stored in convoy_contacts (Convoy-owned, never in shared profiles).
  phone_number?: string;
  whatsapp_number?: string;
  // Identity — read from the shared, verified `profiles` table. `gender` is VERIFIED
  // (SRM Student Portal iden=17) and is null until the student connects their portal.
  gender: UserGender | null;
  gender_verified: boolean;
  department?: string;
  year_of_study?: number;
  batch_year?: number;
  // True once a contact row exists in convoy_contacts.
  has_contact?: boolean;
  // Legacy alias of gender_verified (kept so older callers compile).
  is_verified?: boolean;
  created_at?: string;
}

// Contact-only payload written to convoy_contacts (gender is never set here).
export interface ContactInput {
  id: string;
  full_name: string;
  phone_number: string;
  whatsapp_number?: string;
  department?: string;
  year_of_study?: number;
}

export interface RideListing {
  id: string;
  host_id: string;
  ride_category: 'general' | 'exam';
  origin: string;
  destination: string;
  departure_date: string;
  departure_time: string;
  transport_mode: TransportMode;
  vehicle_type?: string;
  total_seats: number;
  available_seats: number;
  fare_type: FareType;
  estimated_cost_inr?: number;
  gender_preference: GenderPreference;
  notes?: string;
  status: 'active' | 'full' | 'completed' | 'cancelled';
  created_at: string;
  // Host identity resolved from the shared `profiles` table (null when the host has
  // not yet connected their Student Portal, i.e. unverified).
  host_gender: UserGender | null;
  host_department?: string;
  host_batch_year?: number;
  host_year?: number;
  host_is_verified: boolean;
  exam_session?: ExamSession;
  exam_venue?: string;
  exam_course_code?: string;
}

export interface RideRequest {
  id: string;
  ride_id: string;
  passenger_id: string;
  passenger_net_id?: string;
  passenger_name: string;
  passenger_gender: UserGender;
  passenger_department?: string;
  passenger_phone?: string;
  passenger_whatsapp?: string;
  seats_requested: number;
  pickup_landmark?: string;
  message?: string;
  status: RequestStatus;
  created_at: string;
  ride_origin?: string;
  ride_destination?: string;
  ride_departure_time?: string;
  ride_departure_date?: string;
}

export interface UnlockedContact {
  user_id: string;
  full_name: string;
  phone_number: string;
  whatsapp_number?: string;
  role: 'host' | 'passenger';
}

export interface NewRideInput {
  host_id: string;
  ride_category: 'general' | 'exam';
  origin: string;
  destination: string;
  departure_date: string;
  departure_time: string;
  transport_mode: TransportMode;
  vehicle_type?: string;
  total_seats: number;
  available_seats: number;
  fare_type: FareType;
  estimated_cost_inr?: number;
  gender_preference: GenderPreference;
  notes?: string;
  exam_session?: ExamSession;
  exam_venue?: string;
  exam_course_code?: string;
}
