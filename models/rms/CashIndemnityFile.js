import mongoose from "mongoose";
const Schema = mongoose.Schema;

// The release letter and the promotion / assignment letter of a cash
// indemnity request, kept apart so lists of requests never carry file bytes.
const cashIndemnityFileSchema = new Schema({
    request_id: { type: Schema.Types.ObjectId, ref: "CashIndemnity", required: true, index: true },
    kind: { type: String, enum: ["release_letter", "assignment_letter"] },
    filename: { type: String, trim: true },
    mime: { type: String, trim: true },
    size: { type: Number },
    data: { type: Buffer, required: true },
    uploaded_by: { type: String, trim: true },
    uploaded_at: { type: Date, default: Date.now },
});

const CashIndemnityFile = mongoose.model("CashIndemnityFile", cashIndemnityFileSchema);
export default CashIndemnityFile;
