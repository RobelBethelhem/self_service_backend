import mongoose from "mongoose";
const Schema = mongoose.Schema;

const MarriageAllowanceCounterSchema = new Schema({
    year: {
        type: Number,
        required: true,
        unique: true,
    },
    count: {
        type: Number,
        default: 0,
    },
});

// Format: ZB/HC/MAR/00001/26 — one sequence per calendar year.
MarriageAllowanceCounterSchema.statics.getNextReference = async function () {
    const currentYear = new Date().getFullYear();
    const twoDigitYear = String(currentYear % 100).padStart(2, "0");

    const result = await this.findOneAndUpdate(
        { year: currentYear },
        { $inc: { count: 1 }, $setOnInsert: { year: currentYear } },
        { new: true, upsert: true, runValidators: true }
    );

    const paddedCount = result.count.toString().padStart(5, "0");
    return `ZB/HC/MAR/${paddedCount}/${twoDigitYear}`;
};

const MarriageAllowanceCounter = mongoose.model("MarriageAllowanceCounter", MarriageAllowanceCounterSchema);
export default MarriageAllowanceCounter;
