import mongoose from "mongoose";
const Schema = mongoose.Schema;

// One uploaded document of a medical reimbursement claim (receipt, medical
// certificate, prescription, request form). Kept one file per document, apart
// from the claim, so a claim with several scans never nears Mongo's 16 MB
// document limit and lists of claims never carry file bytes.
const medicalClaimFileSchema = new Schema({
    claim_id: { type: Schema.Types.ObjectId, ref: "MedicalClaim", required: true, index: true },
    kind: { type: String, trim: true },
    filename: { type: String, trim: true },
    mime: { type: String, trim: true },
    size: { type: Number },
    data: { type: Buffer, required: true },
    uploaded_by: { type: String, trim: true },
    uploaded_at: { type: Date, default: Date.now },
});

const MedicalClaimFile = mongoose.model("MedicalClaimFile", medicalClaimFileSchema);
export default MedicalClaimFile;
