import mongoose from "mongoose";

const Schema = mongoose.Schema;

const medicalProviderSchema = new Schema({
    short_code: {
        type: String,
        required: true,
        unique: true,
        trim: true,
        uppercase: true
    },
    medical_institution: {
        type: String,
        required: true,
        trim: true
    },
    location: {
        type: String,
        required: true,
        trim: true
    },
    telephone_no: {
        type: String,
        required: true,
        trim: true
    },
    // Which list the provider belongs to on the Medical request form. Rows
    // saved before this field existed have none; the portal then falls back
    // to the old short-code rule (1-36 and 49-51 = Addis Ababa) until an admin
    // saves them with a type.
    location_type: {
        type: String,
        enum: ["addis_ababa", "outside_addis"]
    },
    TimeStamp: {
        type: Date,
        default: Date.now
    }
});

const MedicalProvider = mongoose.model('MedicalProvider', medicalProviderSchema);
export default MedicalProvider;